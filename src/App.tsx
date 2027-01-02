// ── ACM workspace ─────────────────────────────────────────────────────────────
// Wires the four modules into one window:
//   • useDocSync  — initial snapshot + WebSocket pushes + debounced version-checked save
//   • useCodeMirror — the editor (buffer = source of truth); local edits flow OUT
//     via onDocChanged → save; remote/agent edits flow IN via applyRemote
//   • CommentSidebar / Toc — presentational, driven by tokens scanned from the doc
//
// The editor BUFFER is ground truth; `doc` state here mirrors it so review surfaces
// can scan tokens. Accept/reject/resolve are plain ranged edits over the buffer
// (using the shared lib grammar), which then debounce-save to the file.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import type { ViewUpdate } from "@codemirror/view";
import type { StateEffect } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";

import { canQuerySelectionProvenance, useDocSync } from "./client/useDocSync";
import type { SaveState } from "./client/useDocSync";
import { fetchAcmSession } from "./client/session";
import type { AcmSession } from "./client/session";
import { runSuggestionDecision } from "./editor/suggestionApply";
import { decisionAnnotations, decisionEventsFromTransactions, useCodeMirror } from "./editor/useCodeMirror";
import type { CritCallbacks } from "./editor/criticMarkupView";
import CommentSidebar, { MOD } from "./components/CommentSidebar";
import MobileCommentSheet, { mobileReviewEntryLabel } from "./components/MobileCommentSheet";
import MobileCommentComposer from "./components/MobileCommentComposer";
import SelectionActions from "./components/SelectionActions";
import InlineEditPopover from "./components/InlineEditPopover";
import type { ActiveInlinePopover } from "./components/InlineEditPopover";
import HealReview from "./components/HealReview";
import Toc from "./components/Toc";
import FormatToolbar from "./components/FormatToolbar";
import Header from "./components/Header";
import { documentTabTitle } from "./lib/documentTitle";
import ContextMenu from "./components/ContextMenu";
import type { MenuItem, MenuState } from "./components/ContextMenu";
import type { ViewSettings } from "./lib/viewSettings";
import {
  anchorNeedsCentring,
  cardAnchorRanges,
  commentEdgeVisible,
  commentRailExpanded,
  RAIL_TRACK_WIDTH,
  railTrackWidth,
  readingGridColumns,
  reviewAnchorPos,
  stepReviewCard,
  tokenAnchorPos,
} from "./lib/commentRail";
import { isPrintShortcut } from "./lib/printShortcut";
import { useViewSettings, useSeenState, useDictionary, fetchConfig } from "./hooks/useConfigState";
import {
  setCustomWords,
  setSpellVariant,
  ignoreWord,
  misspelledWordAt,
  ensureSpeller,
  collectFlagged,
  fixAllEdits,
  suggestFor,
  subscribeSpell,
} from "./editor/spellcheck";
import type { FlaggedWord } from "./editor/spellcheck";
import { useDocDerived, useSeenDerived } from "./hooks/useDocDerived";
import { closesOnDocumentPointer, useComposer } from "./hooks/useComposer";
import CommandPalette from "./components/CommandPalette";
import type { PaletteAction } from "./components/CommandPalette";
import ShortcutsOverlay from "./components/ShortcutsOverlay";
import SpellingReview from "./components/SpellingReview";
import ToastStack from "./components/Toast";
import RoundsChart from "./components/RoundsChart";
import { useRounds } from "./client/useRounds";
import type { ToastItem } from "./components/Toast";
import PrintDocument, { waitForPrintImages } from "./components/PrintDocument";
import Launcher from "./components/Launcher";
import { isHosted, isHostKey, useHostReport } from "./host/host";
import UnpostedStrip from "./components/UnpostedStrip";
import { followIds, mayMove } from "./lib/activeCard";
import type { FollowIds } from "./lib/activeCard";
import {
  NEW_COMMENT,
  dropUnposted,
  followUnposted,
  groupReplyKey,
  openUnposted,
  lastTypedInto,
  readUnposted,
  respotUnposted,
  shortWords,
  spotOf,
  strandedUnposted,
  unpostedFor,
  useKeepUnposted,
} from "./lib/unposted";
import { pendingFormatField, toggleStrong, toggleEmphasis } from "./editor/formatting";
import { insertLink } from "./editor/blockFormat";
import { editableLinkAtPos } from "./editor/inlineEditModels";
import type { EditableImage, EditableLink, EditableMath } from "./editor/inlineEditModels";
import { ALT } from "./lib/platform";
import { selectionAuthoringShortcut } from "./lib/shortcuts";
import type { ProvenanceSegment } from "./lib/provenance";
import { formatMarkdownTableAt } from "./editor/markdownTable";
import {
  EDIT_IMAGE_EVENT,
  EDIT_LINK_EVENT,
  EDIT_MATH_EVENT,
  TABLE_CELL_COMMENT_EVENT,
} from "./editor/markdownPreview";
import type { InlineEditEventDetail } from "./editor/markdownPreview";
import { insertFootnote } from "./editor/footnoteInsert";
import { flashRange } from "./editor/footnotes";
import { undo, undoDepth } from "@codemirror/commands";
import { usePastThreads } from "./client/usePastThreads";
import ResolvedList, { ResolvedSheet, ReviewTabs } from "./components/ResolvedList";
import { putBackEdit } from "./lib/pastThreads";
import { imageRangeAt, imageThread } from "./editor/imageComment";
import { unfoldDetailsEffects } from "./editor/detailsFold";
import {
  scanTokens,
  applySuggestion,
  anchorHighlightFor,
  formatComment,
  groupCards,
  countWords,
  resolveAnchorEdit,
  healDocument,
  inLiteral,
  suggestionGroupId,
  healOneNestedComment,
  nestedCommentIssues,
  validateMarkup,
  hardWrap,
  acceptedMarkdown,
  suggestionGroupEdits,
  commentKey,
  commentBodyEdit,
  suggestionProposalEdit,
  type SuggestionDiscussion,
} from "./lib/criticmarkup";
import { isComment, isSuggestion } from "./lib/types";
import { deleteFromGroup, EDIT_REQUEST_TEXT, groupIdsOf, groupThread, keepGroupTalk, noteGroupResolveEdits, withNoteGroup } from "./lib/commentGroups";
import {
  activeVisibleReviewCard,
  mobileReviewScrollOptions,
  nextUnseenCard,
  nextVisibleReviewCard,
  keptOpenedCards,
  visibleReviewCards,
} from "./lib/visibleReviewCards";
import { mentionPeople } from "./lib/mentions";
import { isCardSeen, seenAfterDecisions, withCardSeen } from "./lib/seenState";
import {
  commentDeletion,
  eventPlace,
  likeKey,
  threadPlaces,
  threadsLike,
  commentResolveDecision,
  inlineSuggestionDecision,
  structuredSuggestionGroupDecisions,
  threadResolveDecision,
  type DecisionEvent,
  type DecisionQueueUpdate,
} from "./lib/decision";
import type {
  AgentStatus,
  CritToken,
  SuggestionToken,
  CommentToken,
  CommentThread,
  SidebarCard,
} from "./lib/types";
import { cardHasDraft, cardHoldsText, useOpenDraft } from "./lib/openDrafts";
import { SEND_KEYS } from "./lib/shortcuts";
import AgentPill, { type AgentPillHandle, agentAvailable, askFeedback, saveStatusOf } from "./components/AgentPill";
import { MentionContext } from "./components/Mentions";
import { GuidedItem, GuidedOffer, stopKind } from "./components/GuidedReview";
import { type Guide, guideStops, nextOpenStop, settleGroup } from "./lib/guide";
import { composerKeyOutsideBox } from "./components/commentKeys";
import { at } from "./client/address";
import { useAway } from "./client/useAway";
import { openList, usePlaceInList } from "./client/sideList";
import { bringBack, passageMoved, putAwaySpec } from "./editor/putAway";
import { takeOut, takenByDeletion, type Passage, type Taken } from "./lib/putAway";
import { PutAwayButton, PutAwayDrawer, PutAwayInList } from "./components/PutAway";

/** Whether the drawer of passages put away is open, and where it has room beside the page. */
const AWAY_OPEN_KEY = "acm-away-open";
const BESIDE_PAGE = "(min-width: 1100px)";



// Minimal single-range change between two strings (shared prefix/suffix trimmed), so
// a rewrite dispatches as a tight ranged change instead of a whole-doc replace —
// keeps undo granular and avoids a scroll jump.
function dispatchableDiff(before: string, after: string): { from: number; to: number; insert: string } {
  let p = 0;
  const max = Math.min(before.length, after.length);
  while (p < max && before[p] === after[p]) p++;
  let s = 0;
  while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  return { from: p, to: before.length - s, insert: after.slice(p, after.length - s) };
}

export default function App({ initialSession }: { initialSession?: AcmSession } = {}) {
  const [session, setSession] = useState<AcmSession | null>(initialSession ?? null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const viewSettings = useViewSettings();

  useEffect(() => {
    if (initialSession) return; // main.tsx already read it (and settled the browser cache)
    let active = true;
    void fetchAcmSession().then(
      (next) => {
        if (active) setSession(next);
      },
      (cause) => {
        if (active) setSessionError((cause as Error).message);
      },
    );
    return () => {
      active = false;
    };
  }, [initialSession]);

  if (sessionError) return <SessionError message={sessionError} />;
  if (!session) return <LoadingSession />;
  if (session.mode === "launcher") return <Launcher session={session} />;
  if (session.identity) {
    // `acm serve` (ADR-0007): the proxy's verified user signs every comment.
    const author = session.identity.author;
    return (
      <DocumentApp
        {...viewSettings}
        settings={{ ...viewSettings.settings, author }}
        authorLockedTo={session.identity.email}
      />
    );
  }
  return <DocumentApp {...viewSettings} />;
}

function DocumentApp({
  settings,
  onChangeSettings,
  settingsSaveError,
  retrySettings,
  authorLockedTo,
}: ReturnType<typeof useViewSettings> & {
  /** Behind an identity-aware proxy: the verified address the Author is locked to. */
  authorLockedTo?: string;
}) {
  // Remote updates (WS push / reconnect resync / 409) are forwarded into the
  // Workspace once it has registered its handler. An update can arrive in the gap
  // between the initial GET (which mounts Workspace) and Workspace's effect — if
  // the file changed in that window the snapshots differ, so we must NOT drop it.
  // Buffer the latest pending update; Workspace drains it on registration.
  const remoteRef = useRef<((content: string, version: number) => void) | null>(
    null,
  );
  const pendingRemote = useRef<{ content: string; version: number } | null>(null);
  const sync = useDocSync({
    author: settings.author,
    onRemoteUpdate: (content, version) => {
      if (remoteRef.current) remoteRef.current(content, version);
      else pendingRemote.current = { content, version };
    },
  });

  if (sync.initialDoc === null || sync.documentPath === null) {
    return <Loading connected={sync.connected} />;
  }
  return (
    <Workspace
      initialDoc={sync.initialDoc}
      documentPath={sync.documentPath}
      save={sync.save}
      flushNow={sync.flushNow}
      reportSelection={sync.reportSelection}
      connected={sync.connected}
      saveState={sync.saveState}
      lastSavedAt={sync.lastSavedAt}
      agentStatus={sync.agentStatus}
      guide={sync.guide}
      hasUnsavedContent={sync.hasUnsavedContent}
      remoteRef={remoteRef}
      pendingRemote={pendingRemote}
      settings={settings}
      onChangeSettings={onChangeSettings}
      authorLockedTo={authorLockedTo}
      settingsSaveError={settingsSaveError}
      onRetrySettings={retrySettings}
    />
  );
}

function LoadingSession() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-[var(--muted)]">
      Opening ACM…
    </div>
  );
}

export function SessionError({ message }: { message: string }) {
  return (
    <main className="flex h-full items-center justify-center bg-[var(--desk)] p-6 text-[var(--ink)]">
      <div className="max-w-md rounded-xl border border-[var(--line)] bg-[var(--panel)] p-5 shadow-sm">
        <h1 className="text-base font-semibold">ACM could not start</h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">{message}</p>
      </div>
    </main>
  );
}

function Loading({ connected }: { connected: boolean }) {
  return (
    <div className="flex h-full items-center justify-center text-sm text-[var(--muted)]">
      Loading document{connected ? "" : " (connecting…)"}…
    </div>
  );
}

interface WorkspaceProps {
  initialDoc: string;
  documentPath: string;
  save: (content: string, decisionUpdate?: DecisionQueueUpdate) => void;
  flushNow: () => void;
  reportSelection: (from: number, to: number) => void;
  connected: boolean;
  saveState: SaveState;
  lastSavedAt: number | null;
  agentStatus: AgentStatus | null;
  guide: Guide | null;
  hasUnsavedContent: () => boolean;
  remoteRef: React.MutableRefObject<
    ((content: string, version: number) => void) | null
  >;
  pendingRemote: React.MutableRefObject<{ content: string; version: number } | null>;
  settings: ViewSettings;
  onChangeSettings: (patch: Partial<ViewSettings>) => void;
  /** Behind an identity-aware proxy: the verified address the Author is locked to. */
  authorLockedTo?: string;
  settingsSaveError: boolean;
  onRetrySettings: () => void;
}

function Workspace({
  initialDoc,
  documentPath,
  save,
  flushNow,
  reportSelection,
  connected,
  saveState,
  lastSavedAt,
  agentStatus,
  guide: latestGuide,
  hasUnsavedContent,
  remoteRef,
  pendingRemote,
  settings,
  onChangeSettings,
  authorLockedTo,
  settingsSaveError,
  onRetrySettings,
}: WorkspaceProps) {
  // `doc` mirrors the editor buffer so review surfaces can scan tokens.
  const [doc, setDoc] = useState(initialDoc);
  const [activeId, setOpenId] = useState<string | null>(null);
  const openedIn = useRef<unknown>(null); // the document's text as the open card was opened in it
  const setActiveId = useCallback((id: string | null) => {
    openedIn.current = editor.viewRef.current?.state.doc;
    setOpenId(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The ids of seen cards opened from their text while seen cards are hidden.
  const [openedSeen, setOpenedSeen] = useState<readonly string[]>([]);
  const [repositionKey, setRepositionKey] = useState(0);
  const [view, setView] = useState<EditorView | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  // Extra scroll reach (px of scroller bottom padding) so cards stacked below the
  // last line stay reachable — reported by the sidebar as overflow past the last
  // text line. 0 = no overflow. Padding, not content min-height: the page sheet
  // must never stretch past the prose (the old approach left a huge white gap).
  const [scrollReach, setScrollReach] = useState(0);

  // Hide the right-margin comment column when the reading area is too narrow to
  // fit both the prose and the comments (`railTrackWidth`). The inline comment dots
  // and mobile comments sheet keep comments reachable. Driven by the reading area's
  // actual width.
  const readingRef = useRef<HTMLDivElement | null>(null);
  const [railTrack, setRailTrack] = useState(RAIL_TRACK_WIDTH);
  const commentRailWideEnough = railTrack > 0;
  const railWide = useRef(true);
  railWide.current = commentRailWideEnough;
  useEffect(() => {
    const el = readingRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[entries.length - 1].contentRect.width;
      setRailTrack(railTrackWidth(w, isHosted));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);


  // Everything derived from the doc (tokens → threads/cards → suggestions →
  // markup health) — see hooks/useDocDerived.
  const {
    tokens,
    wordCount,
    headings,
    threads,
    cards,
    applicableSuggestionIds,
    suggestionAnchorTextById,
    healIssues,
    diagnostics,
    fixableCount,
    groupOf,
    groupTalkOf,
    groupMembersOf,
    groupNotesOf,
    anchoredCardIds,
    anchorRangeByCardId,
  } = useDocDerived(doc);

  // Who `@` offers in a comment box, and the names drawn as such in comment text (#99).
  const authorNames = JSON.stringify([...new Set(tokens.filter(isComment).map((c) => c.author?.trim() ?? ""))]);
  const rounds = useRounds(doc, saveState === "saved", agentStatus?.rounds);
  const listeningNames = JSON.stringify(agentStatus?.names ?? []);
  const mentions = useMemo(() => {
    const people = mentionPeople(JSON.parse(authorNames), JSON.parse(listeningNames), settings.author);
    return { people, names: [...people.map((p) => p.name), settings.author.trim()] };
  }, [authorNames, listeningNames, settings.author]);

  // "Seen" tracking — content-keyed, non-destructive (state + persistence in
  // useConfigState).
  const documentCommentKeys = useMemo(
    () => new Set(threads.flatMap((thread) => thread.comments.map(commentKey))),
    [threads],
  );
  const { seen, setSeen } = useSeenState(documentPath, documentCommentKeys);

  useEffect(() => {
    document.title = documentTabTitle(documentPath);
  }, [documentPath]);

  // Personal spelling dictionary (persisted). Mirror it into the spellcheck engine
  // whenever it changes so the underline + suggestions honour the user's words.
  const { dictionary, addWord, removeWord } = useDictionary();
  useEffect(() => {
    setCustomWords(dictionary);
  }, [dictionary]);
  // Keep the spellchecker on the selected dictionary (UK/US). Switching rebuilds the
  // engine; the underline repaints once the new variant is ready.
  useEffect(() => {
    setSpellVariant(settings.spellVariant);
  }, [settings.spellVariant]);
  // Per-document ignore list (`acm spell ignore`): seed the session ignore set from
  // settings.json's spellIgnore[<this doc's path>] so CLI-ignored words don't
  // squiggle here either. One-way — the in-app Ignore action stays session-only.
  // Re-seeds on window focus so a CLI ignore lands without a reload (ignoreWord is
  // a Set-add, so re-seeding already-known words is a no-op).
  useEffect(() => {
    const seed = async () => {
      const cfg = await fetchConfig();
      const map = cfg?.spellIgnore;
      const words =
        map && typeof map === "object" && !Array.isArray(map)
          ? (map as Record<string, string[]>)[documentPath]
          : undefined;
      if (Array.isArray(words)) for (const w of words) ignoreWord(w);
    };
    void seed();
    const onFocus = () => void seed();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [documentPath]);
  const { seenThreadIds, unseenCount } = useSeenDerived(cards, seen, settings.author);
  const openedSeenIds = useMemo(() => new Set(openedSeen), [openedSeen]);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  // Once another card, or none, is active, an opened seen card hides again, unless it
  // holds a typed reply; then it does when that reply is posted or dropped.
  const hideInactiveSeen = useCallback(() => {
    setOpenedSeen((ids) => (ids.length ? keptOpenedCards(ids, cardsRef.current, activeId, cardHasDraft) : ids));
  }, [activeId]);
  useLayoutEffect(hideInactiveSeen, [hideInactiveSeen]);
  const visibleCards = useMemo(
    () => visibleReviewCards(cards, seenThreadIds, settings.showSeen, openedSeenIds),
    [cards, seenThreadIds, settings.showSeen, openedSeenIds],
  );
  const activeCard = useMemo<SidebarCard | null>(
    () => activeVisibleReviewCard(cards, seenThreadIds, settings.showSeen, activeId, openedSeenIds),
    [cards, seenThreadIds, settings.showSeen, activeId, openedSeenIds],
  );
  const activeGroups = useMemo(() => {
    const infos = new Map((activeCard?.comments ?? []).flatMap((c) => groupOf.get(c.id) ?? []).map((info) => [info.id, info]));
    return [...infos.values()].map((info) => ({ info, talk: groupTalkOf.get(info.id) ?? [] }));
  }, [activeCard, groupTalkOf, groupOf]);
  const hasVisibleCards = visibleCards.length > 0;
  // Mutation callbacks invoked by editor widgets. They need the live view, which
  // useCodeMirror returns below — so widgets call through a stable proxy that
  // reads the freshest handlers from this ref. The proxy identity never changes,
  // so the editor's callbacks facet is configured exactly once.
  const handlersRef = useRef<CritCallbacks>({
    onAccept: () => {},
    onReject: () => {},
    onCommentClick: () => {},
    onSuggestionClick: () => {},
    onAcceptSuggestion: () => {},
    onRejectSuggestion: () => {},
  });
  const stableCallbacks = useMemo<CritCallbacks>(
    () => ({
      onAccept: (from, to) => handlersRef.current.onAccept(from, to),
      onReject: (from, to) => handlersRef.current.onReject(from, to),
      onCommentClick: (from, to) => handlersRef.current.onCommentClick(from, to),
      onSuggestionClick: (from, to) => handlersRef.current.onSuggestionClick(from, to),
      onAcceptSuggestion: (from, to) => handlersRef.current.onAcceptSuggestion(from, to),
      onRejectSuggestion: (from, to) => handlersRef.current.onRejectSuggestion(from, to),
    }),
    [],
  );

  const onUpdate = useCallback((u: ViewUpdate) => {
    const decided = decisionEventsFromTransactions(u.transactions);
    if (decided.length > 0) {
      const [before, after] = [u.startState.doc.toString(), u.state.doc.toString()];
      setSeen((p) => new Set(seenAfterDecisions(p, decided, settings.author, before, after)));
    }
    // Re-anchor the sidebar only on geometry changes that are NOT from a doc edit
    // (resize/reflow/font). geometryChanged fires on nearly every keystroke (content
    // height changes), but doc edits are already covered by the sidebar's `threads`
    // dep — bumping here too would re-measure twice per keystroke. Scroll is handled
    // imperatively inside the sidebar, so we never bump on viewportChanged.
    if (u.geometryChanged && !u.docChanged) setRepositionKey((k) => k + 1);
    const pendingChanged =
      u.startState.field(pendingFormatField, false) !== u.state.field(pendingFormatField, false);
    if (u.selectionSet || u.docChanged || pendingChanged) {
      const sel = u.state.selection.main;
      setHasSelection(!sel.empty);
      setSelectionRange(sel.empty ? null : { from: sel.from, to: sel.to });
      setToolbarTick((n) => n + 1);
      // Tell the server where the caret is so agent writes avoid this span (#38).
      if (u.selectionSet || u.docChanged) reportSelection(sel.from, sel.to);
    }
    if (u.selectionSet || u.docChanged) {
      // If the document changes while a math/image/create popover is open, its
      // offsets may now be stale — dismiss it cleanly. For an open prose link
      // popover, keep it synced while the caret stays inside that link or close it.
      setActivePopover((current) => {
        if (!current) return null;
        if (current.kind !== "link" || current.mode !== "edit") {
          return u.docChanged ? null : current;
        }
        const sel = u.state.selection.main;
        if (!sel.empty) return null;
        const live = editableLinkAtPos(u.state, sel.head);
        if (!live) return null;
        if (u.docChanged) {
          return { ...current, target: live };
        }
        return live.from === current.target.from && live.to === current.target.to
          ? current
          : null;
      });
    }
  }, [reportSelection, setSeen, settings.author]);

  // The keyboard-shortcuts cheat sheet — opened from the palette, settings, and
  // ⌘/. Declared here (ahead of useCodeMirror) so the editor's ⌘/ keybinding can
  // toggle it via onShowShortcuts.
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // The comment column's two lists: the open comments, and those no longer in the text (#108).
  const [reviewTab, setReviewTab] = useState<"open" | "resolved">("open");
  const { past, decided } = usePastThreads(doc, saveState === "saved", connected, reviewTab === "resolved");

  // Bottom-right toasts — feedback for actions with an off-screen side effect
  // (an image drop writes a file: "Saved assets/…"). Auto-dismiss after 4s.
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastId = useRef(0);
  const toastTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const dismissToast = useCallback((id: number) => {
    clearTimeout(toastTimers.current.get(id));
    toastTimers.current.delete(id);
    setToasts((ts) => ts.filter((t) => t.id !== id));
  }, []);
  // One with something to do stays longer, and gives way to the next one of its kind.
  const pushToast = useCallback((message: string, kind: ToastItem["kind"] = "info", action?: ToastItem["action"]) => {
    const id = ++toastId.current;
    setToasts((ts) => [...ts.filter((t) => !action || t.action?.label !== action.label), { id, message, kind, action }]);
    toastTimers.current.set(id, setTimeout(() => dismissToast(id), action ? 8000 : 4000));
  }, [dismissToast]);
  // Pending dismiss timers must not fire into an unmounted Workspace.
  useEffect(() => () => toastTimers.current.forEach(clearTimeout), []);
  const toggleNotifyEach = useCallback(
    () => onChangeSettings({ notifyEachComment: !settings.notifyEachComment }),
    [onChangeSettings, settings.notifyEachComment],
  );

  const passageUndone = useRef<(passage: Passage, away: boolean) => void>(() => {});
  const editor = useCodeMirror({
    initialDoc,
    callbacks: stableCallbacks,
    onDocChanged: (content, decisionUpdate) => {
      setDoc(content);
      save(content, decisionUpdate);
    },
    onUpdate,
    onShowShortcuts: () => setShortcutsOpen((o) => !o),
    onToast: pushToast,
    onPassageUndone: (passage, away) => passageUndone.current(passage, away),
    lineNumbers: settings.lineNumbers,
    page: settings.page,
    bionic: settings.bionic,
    spellcheck: settings.spellcheck,
    richPreview: settings.richPreview,
  });

  // Selection state powers the "Add comment" affordance.
  const [hasSelection, setHasSelection] = useState(false);
  // Bumps whenever the selection, document, or pending inline format changes so
  // the toolbar's paragraph style and B/I/U pressed states stay current.
  const [toolbarTick, setToolbarTick] = useState(0);
  // Active floating popover for inline link, math, or image editing (rich preview).
  const [activePopover, setActivePopover] = useState<ActiveInlinePopover | null>(null);
  const closePopover = useCallback(() => setActivePopover(null), []);
  const [selectionRange, setSelectionRange] = useState<{ from: number; to: number } | null>(null);
  const [selectionProvenance, setSelectionProvenance] = useState<ProvenanceSegment[] | null>(null);
  const [selectionProvenanceLoading, setSelectionProvenanceLoading] = useState(false);

  useEffect(() => {
    if (!selectionRange || !canQuerySelectionProvenance(saveState, connected)) {
      setSelectionProvenance(null);
      setSelectionProvenanceLoading(false);
      return;
    }
    const controller = new AbortController();
    setSelectionProvenanceLoading(true);
    const query = new URLSearchParams({
      from: String(selectionRange.from),
      to: String(selectionRange.to),
    });
    void fetch(at(`/api/provenance?${query}`), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`provenance request failed (${response.status})`);
        return response.json() as Promise<{ segments?: ProvenanceSegment[] }>;
      })
      .then((result) => {
        if (!controller.signal.aborted) {
          setSelectionProvenance(Array.isArray(result.segments) ? result.segments : []);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setSelectionProvenance([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setSelectionProvenanceLoading(false);
      });
    return () => controller.abort();
  }, [selectionRange, lastSavedAt, saveState, connected]);

  // Spelling review modal: a deduped list of every flagged word in the document.
  // `flagged` is recomputed fresh whenever the list is shown (settings popover or the
  // modal) — a whole-doc scan, cheap without suggestions; never per-keystroke.
  const [spellReviewOpen, setSpellReviewOpen] = useState(false);
  const [flagged, setFlagged] = useState<FlaggedWord[]>([]);
  const refreshFlagged = useCallback(() => {
    const v = editor.viewRef.current;
    ensureSpeller(); // idempotent — covers spell check having just been switched on
    setFlagged(v ? collectFlagged(v) : []);
  }, [editor.viewRef]);
  const openSpellReview = useCallback(() => {
    refreshFlagged();
    setSpellReviewOpen(true);
  }, [refreshFlagged]);
  // Fix every occurrence of a flagged word in one undoable, case-preserving edit.
  const fixSpelling = useCallback(
    (lower: string, replacement: string) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const edits = fixAllEdits(v, lower, replacement);
      if (edits.length) v.dispatch({ changes: edits });
    },
    [editor.viewRef],
  );

  // Travel to a card's or composer's anchor (#43): an anchor already comfortably
  // in view stays put, so clicking a visible card or opening a composer does not
  // move the page; otherwise it lands in the MIDDLE of the view so the active
  // card or composer box is never clipped above the top or cut off at the bottom.
  const revealReviewAnchor = useCallback((v: EditorView, from: number) => {
    const unfold = unfoldDetailsEffects(v.state, from);
    if (unfold.length > 0) {
      v.dispatch({ effects: [...unfold, EditorView.scrollIntoView(from, { y: "center" })] });
      return;
    }
    const coords = v.coordsAtPos(from, 1) ?? v.coordsAtPos(from, -1);
    const box = v.scrollDOM.getBoundingClientRect();
    if (!coords || anchorNeedsCentring(coords.top, coords.bottom, box.top, box.bottom)) {
      v.dispatch({ effects: EditorView.scrollIntoView(from, { y: "center" }) });
    }
  }, []);

  // The comment composer (state + post/suggest-edit actions) — see hooks/useComposer.
  const reportComposerError = useCallback((message: string) => pushToast(message, "error"), [pushToast]);
  const {
    composing,
    draft,
    setDraft,
    composerKind,
    composerAnchored,
    openComposer,
    openSuggestionComposer,
    cancelComposer,
    postComment,
  } = useComposer(
    editor.viewRef,
    settings.author,
    setSeen,
    editor.setComposerAnchor,
    reportComposerError,
    revealReviewAnchor,
  );

  // ── Passages put away (#98) ─────────────────────────────────────────────────
  const away = useAway(documentPath);
  const { read: readPassages, keep: keepPassage, drop: dropPassage } = away;
  const placeInList = usePlaceInList();
  // null: never opened or closed, so the first passage put away shows where it went.
  const [awayOpen, setAwayOpen] = useState<boolean | null>(() => {
    if (!matchMedia(BESIDE_PAGE).matches) return false; // it would be over the page
    const kept = localStorage.getItem(AWAY_OPEN_KEY);
    return kept === null ? null : kept === "1";
  });
  const awayShown = awayOpen === true && !placeInList;
  const showAway = useCallback((open: boolean) => {
    setAwayOpen(open);
    // Over the page it is opened for a moment, which says nothing about the next time.
    if (matchMedia(BESIDE_PAGE).matches) localStorage.setItem(AWAY_OPEN_KEY, open ? "1" : "0");
  }, []);
  const toggleAway = useCallback(() => (placeInList ? openList() : showAway(!awayShown)), [placeInList, awayShown, showAway]);
  const awayFailed = useCallback((error: unknown) => pushToast(`The file of what is put away could not be written: ${(error as Error).message}`, "error"), [pushToast]);

  /** Whether a passage is to be in the drawer, for what an undo changes while one waits. */
  const isAway = useRef(new Map<string, boolean>());
  /** How often each has moved, for one that waits to see whether another move came first. */
  const moves = useRef(new Map<string, number>());
  /** Those whose text has left, and that no file has yet. */
  const unkept = useRef(new Set<string>());
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (unkept.current.size === 0) return;
      event.preventDefault(); // the browser's "Leave site?" prompt
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, []);
  /** Keep a passage that left the text, or let go of one that is back once the file has it:
   *  its words are always in one of the two. */
  const follow = useCallback(
    async (passage: Passage, away: boolean) => {
      isAway.current.set(passage.id, away);
      const move = (moves.current.get(passage.id) ?? 0) + 1;
      moves.current.set(passage.id, move);
      unkept.current[away ? "add" : "delete"](passage.id);
      const now = new Date().toISOString(); // also for a redo
      for (let told = false; away && moves.current.get(passage.id) === move; ) {
        try {
          await keepPassage({ ...passage, at: now });
          if (moves.current.get(passage.id) === move) unkept.current.delete(passage.id); // else a later one says when
          return;
        } catch (error) {
          if (!told) awayFailed(error); // the text has it no more: tried until the file does
          told = true;
          await new Promise((done) => setTimeout(done, 2000));
        }
      }
      if (away) return;
      try {
        await null; // an undo is told of before its change is known as one to save
        flushNow();
        while (hasUnsavedContent()) await new Promise((done) => setTimeout(done, 100));
        if (moves.current.get(passage.id) === move) await dropPassage(passage.id, passage.text);
      } catch (error) {
        awayFailed(error);
      } finally {
        if (moves.current.get(passage.id) === move) isAway.current.delete(passage.id);
      }
    },
    [keepPassage, dropPassage, flushNow, hasUnsavedContent, awayFailed],
  );

  /** Take `text` out with `take` once it is kept. */
  const putAway = useCallback(
    async (taken: Taken, take: (v: EditorView, passage: Passage) => boolean) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const passage = { ...taken, id: crypto.randomUUID().slice(0, 8), at: new Date().toISOString() };
      const { doc } = v.state;
      try {
        await keepPassage(passage);
      } catch (error) {
        awayFailed(error);
        return;
      }
      if (!v.state.doc.eq(doc) || !take(v, passage)) {
        await dropPassage(passage.id).catch(awayFailed);
        pushToast("The text changed just then, so nothing was put away. Try again.", "error");
        return;
      }
      if (awayOpen === null && !placeInList) showAway(true);
      pushToast("Put away. It is kept beside the document.");
    },
    [editor.viewRef, keepPassage, dropPassage, awayFailed, pushToast, awayOpen, placeInList, showAway],
  );
  const putSelectionAway = useCallback(() => {
    const v = editor.viewRef.current;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const taken = takeOut(v.state.doc.toString(), from, to);
    if (!taken) return pushToast("Select the text to put away first.", "error");
    void putAway(taken.passage, (view, passage) => {
      view.dispatch(putAwaySpec({ from: taken.from, to: taken.to }, passage));
      return true;
    });
  }, [editor.viewRef, putAway, pushToast]);
  const putPassageBack = useCallback(
    async ({ id }: Passage, here: boolean) => {
      const v = editor.viewRef.current;
      if (!v) return;
      if (isAway.current.get(id) === false) return; // it is on its way back
      isAway.current.set(id, false);
      const moved = moves.current.get(id);
      // As its file has it now: a person or an agent may have written in it since.
      const passage = await readPassages().then((all) => all.find((one) => one.id === id), awayFailed);
      if (moves.current.get(id) !== moved) return; // an undo or redo moved it meanwhile
      if (!passage) return void isAway.current.delete(id);
      const found = bringBack(v, passage, here);
      void follow(passage, false);
      const beside = matchMedia(BESIDE_PAGE).matches;
      if (!beside) showAway(false);
      if (found !== "place") {
        pushToast(`The text around it has changed, so it is at the end of ${found === "section" ? `“${passage.under}”` : "the document"}.`);
      }
      if (beside) v.focus(); // elsewhere that brings up the keyboard
    },
    [editor.viewRef, readPassages, awayFailed, follow, showAway, pushToast],
  );
  const deletePassage = useCallback(
    (passage: Passage) => {
      if (window.confirm("Delete this passage for good? It is not in the document any more.")) void dropPassage(passage.id).catch(awayFailed);
    },
    [dropPassage, awayFailed],
  );
  passageUndone.current = (passage, away) => void follow(passage, away);
  useOpenDraft(() => !composing || !draft.trim() || postComment());
  const agentPill = useRef<AgentPillHandle>(null);

  const selected = composing ? editor.viewRef.current?.state.selection.main : undefined;
  useKeepUnposted(documentPath, {
    key: NEW_COMMENT,
    text: draft,
    mode: composerKind === "suggestion" ? "suggestion" : "reply",
    quote: selected ? shortWords(editor.viewRef.current!.state.sliceDoc(selected.from, selected.to)) : "",
    spot: null,
  });
  useHostReport(view, documentPath, doc, saveState, connected);
  // (as the first render draws the boxes, before one shows what was kept)
  useState(() => openUnposted(documentPath, doc));
  const spotOfToken = (tokenId: string) => spotOf(doc, tokens, tokenId);
  const followOpenBoxes = useRef<((follow: FollowIds) => void) | null>(null);
  // An id can come to name another copy of the same markup, by an agent's write, a paste or
  // an undo, and a stray Alt+Y must never accept the wrong suggestion: the open card stays
  // open only where it is certainly the same one, and what is typed in its box goes with it.
  const [discards, setDiscards] = useState(0);
  const drawn = useRef({ doc, tokens, cards, activeId });
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = { doc, tokens, cards, activeId };
    if (before.doc === doc) return;
    if (!mayMove(before.cards, cards)) return respotUnposted(documentPath, doc, tokens);
    followUnposted(documentPath, before.doc, doc, undefined, before.tokens, tokens);
    const follow = followIds(before.doc, doc, before.tokens, tokens);
    followOpenBoxes.current?.(follow);
    setOpenedSeen((ids) => (ids.length ? ids.flatMap((id) => follow.card(id) ?? []) : ids));
    // (the card is found by any comment in it: its own id can be another suggestion's by now.
    // A decision made here has opened the next card in the document as it is now)
    if (openedIn.current !== editor.viewRef.current?.state.doc) setActiveId(follow.comment(activeId));
    setDiscards((n) => n + 1);
  }, [doc, cards, tokens, activeId, documentPath, editor.viewRef, setActiveId]);
  const keysThere = () => new Set([...tokens.map((t) => t.id), ...[...groupOf.values()].map((g) => groupReplyKey(g.id))]);
  // Words whose comment has gone: read again whenever the document's comments change.
  const stranded = useMemo(
    () => strandedUnposted(readUnposted(documentPath), keysThere()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [documentPath, tokens, discards],
  );
  // (a box may take them in as it draws: a reply to a group that is down to one edit)
  useEffect(() => {
    if (stranded.some(({ key }) => !unpostedFor(documentPath, key))) setDiscards((n) => n + 1);
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = selectionAuthoringShortcut(event);
      if (!action) return;
      const current = editor.viewRef.current;
      // A clicked image is selected with the focus on its pencil.
      const focused = current?.hasFocus || document.activeElement?.closest(".cm-md-image");
      if (!current || !focused || current.state.selection.main.empty) return;
      event.preventDefault();
      if (action === "comment") openComposer();
      else if (action === "suggestion") openSuggestionComposer();
      else putSelectionAway();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor.viewRef, openComposer, openSuggestionComposer, putSelectionAway]);

  // The composer's keys keep working once focus has gone back to the document (a
  // click into the text while the box is open): without this, Mod-Shift-Enter and
  // Mod-Enter reached CodeMirror and did nothing, and the box and its blue anchor
  // stayed. Capture phase, so CodeMirror's own Mod-Enter never runs first.
  useEffect(() => {
    if (!composing) return;
    const onKey = (event: KeyboardEvent) => {
      const el = event.target as HTMLElement | null;
      if (el !== document.body && !el?.closest?.(".cm-editor")) return;
      const action = composerKeyOutsideBox(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "cancel") cancelComposer();
      else postComment(action === "post-done");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [composing, cancelComposer, postComment]);

  useEffect(() => {
    if (!settings.richPreview) setActivePopover(null);
  }, [settings.richPreview]);

  useEffect(() => {
    const current = view ?? editor.viewRef.current;
    if (!current) return;
    const onTableCellComment = (event: Event) => {
      const detail = (event as CustomEvent<{ from: number; to: number }>).detail;
      if (!detail || detail.to <= detail.from) return;
      current.dispatch({
        selection: { anchor: detail.from, head: detail.to },
        scrollIntoView: true,
      });
      current.focus();
      openComposer();
    };
    const onEditLink = (event: Event) => {
      const detail = (event as CustomEvent<InlineEditEventDetail<EditableLink>>).detail;
      if (!detail) return;
      setActivePopover({
        kind: "link",
        mode: "edit",
        target: detail.target,
        anchor: detail.anchor,
        autoFocus: false,
      });
    };
    const onEditMath = (event: Event) => {
      const detail = (event as CustomEvent<InlineEditEventDetail<EditableMath>>).detail;
      if (!detail) return;
      setActivePopover({
        kind: "math",
        target: detail.target,
        anchor: detail.anchor,
      });
    };
    const onEditImage = (event: Event) => {
      const detail = (event as CustomEvent<InlineEditEventDetail<EditableImage>>).detail;
      if (!detail) return;
      setActivePopover({
        kind: "image",
        target: detail.target,
        anchor: detail.anchor,
      });
    };
    current.dom.addEventListener(TABLE_CELL_COMMENT_EVENT, onTableCellComment);
    current.dom.addEventListener(EDIT_LINK_EVENT, onEditLink);
    current.dom.addEventListener(EDIT_MATH_EVENT, onEditMath);
    current.dom.addEventListener(EDIT_IMAGE_EVENT, onEditImage);
    return () => {
      current.dom.removeEventListener(TABLE_CELL_COMMENT_EVENT, onTableCellComment);
      current.dom.removeEventListener(EDIT_LINK_EVENT, onEditLink);
      current.dom.removeEventListener(EDIT_MATH_EVENT, onEditMath);
      current.dom.removeEventListener(EDIT_IMAGE_EVENT, onEditImage);
    };
  }, [view, editor.viewRef, openComposer]);

  const handleToolbarInsertLink = useCallback(() => {
    const v = editor.viewRef.current;
    if (!v) return;
    if (!settings.richPreview) {
      insertLink(v);
      return;
    }
    const sel = v.state.selection.main;
    const existing = editableLinkAtPos(v.state, sel.head);
    const startCoords = v.coordsAtPos(sel.from, -1) ?? v.coordsAtPos(sel.from, 1);
    const endCoords = v.coordsAtPos(sel.to, 1) ?? v.coordsAtPos(sel.to, -1);
    const box = v.dom.getBoundingClientRect();
    const anchor =
      startCoords && endCoords
        ? {
            left: Math.min(startCoords.left, endCoords.left),
            right: Math.max(startCoords.right, endCoords.right),
            top: Math.min(startCoords.top, endCoords.top),
            bottom: Math.max(startCoords.bottom, endCoords.bottom),
          }
        : {
            left: box.left + 48,
            right: box.left + 200,
            top: box.top + 80,
            bottom: box.top + 104,
          };

    if (existing && (sel.empty || (sel.from >= existing.from && sel.to <= existing.to))) {
      setActivePopover({
        kind: "link",
        mode: "edit",
        target: existing,
        anchor,
        autoFocus: "url",
      });
      return;
    }

    const initialText = sel.empty ? "" : v.state.sliceDoc(sel.from, sel.to);
    setActivePopover({
      kind: "link",
      mode: "create",
      from: sel.from,
      to: sel.to,
      initialText,
      anchor,
      autoFocus: initialText ? "url" : "text",
    });
  }, [editor.viewRef, settings.richPreview]);

  // A new composer belongs to the comment rail just like an existing thread. Keep
  // the surface mounted for its final fade, but collapse the column immediately
  // once neither a visible card nor a composer needs it.
  const showResolved = reviewTab === "resolved" && past.length > 0 && !composing && activeCard === null;
  // A guided review shows its items in the page (#96), so the margin cards step aside,
  // unless the person opens one of them from the text or writes a comment.
  const [guide, setGuide] = useState(latestGuide);
  const [guideWriting, setGuideWriting] = useState(false);
  const stops = useMemo(() => (guide ? guideStops(guide, doc, cards, settings.author) : []), [guide, doc, cards, settings.author]);
  const [guideAt, setGuideAt] = useState<number | null>(null);
  const [guideStarted, setGuideStarted] = useState(false);
  const guidePutAwayKey = `acm-guide-put-away:${encodeURIComponent(documentPath)}`;
  const [guidePutAway, setGuidePutAway] = useState(() => localStorage.getItem(guidePutAwayKey));
  const guideId = guide?.id ?? null;
  if ((latestGuide?.id ?? null) !== guideId && !guideWriting) {
    // Another guide, or none any more: never go on with it by itself, and only once the
    // reply being written in this one is sent or dropped.
    setGuide(latestGuide);
    setGuideAt(null);
    setGuideStarted(false);
  }
  const guiding = guideAt !== null && guideAt < stops.length;
  const [answering, setAnswering] = useState(false); // in the margin, with text already written
  const railNeeded =
    commentRailExpanded(settings.commentRail, hasVisibleCards || answering || showResolved, composing) &&
    (!guiding || composing || activeCard !== null || showResolved || answering || cardHoldsText());
  const [railMounted, setRailMounted] = useState(railNeeded);
  useEffect(() => {
    if (railNeeded && commentRailWideEnough) {
      setRailMounted(true);
      return;
    }
    const timer = setTimeout(() => setRailMounted(false), 220);
    return () => clearTimeout(timer);
  }, [railNeeded, commentRailWideEnough]);
  const railExpanded = commentRailWideEnough && railNeeded;
  const railSurfaceMounted = commentRailWideEnough && (railMounted || railNeeded);
  const commentsEdgeVisible = commentEdgeVisible(
    settings.commentRail,
    commentRailWideEnough,
    railExpanded,
    hasVisibleCards,
  );
  useEffect(() => {
    if (!railExpanded) setScrollReach(0);
  }, [railExpanded]);
  const toggleCommentRail = useCallback(() => {
    onChangeSettings({ commentRail: commentsEdgeVisible ? "hide" : "show" });
  }, [commentsEdgeVisible, onChangeSettings]);

  // Surface the (once-created) view as state so the sidebar gets it. The hook's
  // view-creation effect runs before this one (registered earlier), so viewRef is
  // populated by now.
  useEffect(() => {
    setView(editor.viewRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reading-progress bar: how far the reader has scrolled through the document,
  // 0→1. Measured off the editor's own scroller (the buffer is the scroll
  // container). rAF-coalesced so a burst of scroll events repaints once per
  // frame, and re-measured when EITHER the content height (typing, reflow, font
  // swap, a remote edit) OR the viewport height changes (window resize while
  // scrolled — that shifts clientHeight, the denominator) so the bar stays
  // honest without a scroll event.
  const [readProgress, setReadProgress] = useState(0);
  useEffect(() => {
    if (!view || !settings.progressBar) return;
    const scroller = view.scrollDOM;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const max = scroller.scrollHeight - scroller.clientHeight;
      setReadProgress(max > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / max)) : 0);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(view.contentDOM); // content height (scrollHeight)
    ro.observe(scroller); // viewport height (clientHeight — the denominator)
    return () => {
      scroller.removeEventListener("scroll", schedule);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [view, settings.progressBar]);

  // On load, land where the conversation is (#20): scroll to the LAST open
  // (unseen) thread's anchor — or the last thread overall when everything's
  // seen — instead of the top. One-shot on mount: threads/seen are both derived
  // synchronously from the initial doc + localStorage, so the first run sees the
  // real targets; the guard trips regardless so a thread added later by an agent
  // never yanks the reader's scroll. rAF lets CM finish its first measure.
  // KNOWN trade-off: the server's seen-set hydrates async (fetchConfig) and may
  // be ahead of localStorage on a multi-device setup — we scroll against the
  // local snapshot rather than visibly delaying the landing on a fetch.
  const didInitialScroll = useRef(false);
  useEffect(() => {
    if (didInitialScroll.current) return;
    didInitialScroll.current = true;
    const v = editor.viewRef.current;
    const ordered = cards.filter((card) => card.comments.length > 0);
    if (!v || ordered.length === 0) return;
    const unseen = ordered.filter((card) => !seenThreadIds.has(card.id));
    const target = (unseen.length ? unseen : ordered).at(-1)!;
    const targetPos = tokenAnchorPos(target, cards, anchorRangeByCardId);
    requestAnimationFrame(() => {
      v.dispatch({ effects: EditorView.scrollIntoView(targetPos, { y: "center" }) });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A reload comes back to the card a reply was being typed on, over the landing above.
  useEffect(() => {
    const typedInto = lastTypedInto(readUnposted(documentPath), keysThere());
    const card = typedInto && cards.find((c) => c.id === typedInto || c.comments.some((t) => t.id === typedInto || groupReplyKey(groupOf.get(t.id)?.id ?? "") === typedInto));
    if (!card) return;
    setOpenedSeen([card.id]); // (a seen one would be hidden, and the words with it)
    setActiveId(card.id);
    const at = tokenAnchorPos(card, cards, anchorRangeByCardId);
    // (a frame later still, the page knows whether its comments open beside the text or over the lower half of it)
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const v = editor.viewRef.current;
      if (!v) return;
      const place = railWide.current ? ({ y: "center" } as const) : mobileReviewScrollOptions();
      v.dispatch({ effects: [...unfoldDetailsEffects(v.state, at), EditorView.scrollIntoView(at, place)] });
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Register the remote-update handler: rebase the editor (scroll-preserving) and
  // mirror into `doc`. applyRemote tags the transaction so it won't echo-save.
  // Also drains any update buffered before this ran.
  useEffect(() => {
    const handler = (content: string) => {
      editor.applyRemote(content);
      setDoc(content);
      setActivePopover(null);
    };
    remoteRef.current = handler;
    if (pendingRemote.current) {
      const buffered = pendingRemote.current;
      pendingRemote.current = null;
      handler(buffered.content);
    }
    return () => {
      remoteRef.current = null;
    };
  }, [editor, remoteRef, pendingRemote]);

  // ── Buffer mutations (the shared grammar over the source-of-truth buffer) ─────
  const gotoToken = useCallback(
    (token: CritToken) => {
      setActiveId(token.id);
      const v = editor.viewRef.current;
      if (!v) return;
      const pos = tokenAnchorPos(token, cards, anchorRangeByCardId);
      v.dispatch({
        effects: [
          ...unfoldDetailsEffects(v.state, pos),
          EditorView.scrollIntoView(pos, { y: "center" }),
        ],
      });
    },
    [editor.viewRef, cards, anchorRangeByCardId],
  );

  // Locate an edit: scroll a span into view and flash it (no cursor move). Used by
  // the group views to jump from a member row to the exact span it edits.
  const locateSpan = useCallback(
    (from: number, to: number) => {
      const v = editor.viewRef.current;
      if (v) flashRange(v, from, to);
    },
    [editor.viewRef],
  );

  const applyMutation = useCallback(
    (from: number, to: number, mode: "accept" | "reject") => {
      const v = editor.viewRef.current;
      if (!v) return;
      const content = v.state.doc.toString();
      const contentTokens = scanTokens(content);
      const token = contentTokens.find(
        (candidate): candidate is SuggestionToken =>
          isSuggestion(candidate) && candidate.from === from && candidate.to === to,
      );
      if (!token) return;
      const raw = content.slice(from, to);
      const insert = applySuggestion(raw, mode);
      const event = inlineSuggestionDecision(token, mode, settings.author, "gui");
      v.dispatch({
        changes: { from, to, insert },
        annotations: decisionAnnotations([event]),
      });
      setActiveId(null);
    },
    [editor.viewRef, settings.author],
  );

  const resolveComment = useCallback(
    (token: CommentToken) => {
      const v = editor.viewRef.current;
      if (!v) return;
      // Strip the whole anchor (highlight + comment), not just the comment, so no
      // orphaned `{==…==}` is left behind.
      const content = v.state.doc.toString();
      const edit = resolveAnchorEdit(content, token.from, token.to);
      const event = commentResolveDecision(content, token, settings.author, "gui");
      v.dispatch({ changes: edit, annotations: decisionAnnotations([event]) });
      // Clear selection: this edit shifts every later token's positional id.
      setActiveId(null);
    },
    [editor.viewRef, settings.author],
  );

  const acceptToken = useCallback(
    (t: SuggestionToken) => applyMutation(t.from, t.to, "accept"),
    [applyMutation],
  );
  const rejectToken = useCallback(
    (t: SuggestionToken) => applyMutation(t.from, t.to, "reject"),
    [applyMutation],
  );
  const defaultApplyDiscussion: SuggestionDiscussion = settings.applyAndResolve
    ? "resolve-thread"
    : "keep-discussion";

  // Accept / reject a structured `SUGGEST:` comment. Ordinary Apply keeps the
  // surrounding discussion; Apply & resolve consumes the complete thread in the
  // same CodeMirror transaction as the wording change.
  const runSuggestionEdit = useCallback(
    (
      comment: CommentToken,
      mode: "accept" | "reject",
      discussion: SuggestionDiscussion = "keep-discussion",
      effects?: readonly StateEffect<unknown>[],
    ) => {
      const v = editor.viewRef.current;
      if (!v) return false;
      const changed = runSuggestionDecision(
        v,
        comment,
        mode,
        discussion,
        settings.author,
        (message) => pushToast(message, "error"),
        effects,
      );
      if (changed) setActiveId(null);
      return changed;
    },
    [editor.viewRef, pushToast, settings.author],
  );

  /** A suggested deletion, applied with its text kept for later (#98). */
  const putDeletionAway = useCallback(
    (suggestion: CommentToken | SuggestionToken) => {
      const taken = takenByDeletion(editor.viewRef.current?.state.doc.toString() ?? "", suggestion);
      if (!taken) return;
      void putAway(taken.passage, (v, passage) => {
        // What was said there goes along, so nothing of it is to stay.
        if (isComment(suggestion)) return runSuggestionEdit(suggestion, "accept", "resolve-thread", [passageMoved(passage, true)]);
        v.dispatch({
          ...putAwaySpec(taken, passage),
          annotations: [...decisionAnnotations([inlineSuggestionDecision(suggestion, "accept", settings.author, "gui")]), isolateHistory.of("full")],
        });
        return true;
      });
    },
    [editor.viewRef, putAway, runSuggestionEdit, settings.author],
  );

  // Accept / reject EVERY member of a suggestion group (#21), or all but the
  // `unticked` ones (#25), as ONE transaction (array of changes in original
  // coordinates → atomic apply + a single undo). Edits and decision events use the
  // same `unticked`, so the history matches what changed.
  const runGroupEdit = useCallback(
    (
      groupId: string,
      mode: "accept" | "reject",
      discussion: SuggestionDiscussion = "keep-discussion",
      unticked?: ReadonlySet<string>,
    ) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const content = v.state.doc.toString();
      const effectiveDiscussion = mode === "accept" ? discussion : "keep-discussion";
      const { edits, skipped } = suggestionGroupEdits(
        content,
        groupId,
        mode,
        effectiveDiscussion,
        unticked,
      );
      if (edits.length) {
        const events = structuredSuggestionGroupDecisions(
          content,
          groupId,
          mode,
          mode === "accept"
            ? effectiveDiscussion === "resolve-thread"
              ? "apply-resolve"
              : "apply"
            : "reject",
          settings.author,
          "gui",
          unticked,
        );
        if (events.length !== edits.length) {
          pushToast("Could not record every group decision. No changes were made.", "error");
          return;
        }
        const [kept] = keepGroupTalk(content, [{ edits, events }]);
        v.dispatch({ changes: kept.edits, annotations: decisionAnnotations(kept.events) });
        setActiveId(null);
        if (skipped > 0) {
          pushToast(
            `${skipped} conflicting group edit${skipped === 1 ? " was" : "s were"} left open.`,
          );
        }
      } else if (skipped > 0) {
        pushToast(
          `No changes made: ${skipped} conflicting group edit${skipped === 1 ? " remains" : "s remain"} open.`,
          "error",
        );
      }
    },
    [editor.viewRef, pushToast, settings.author],
  );

  // ── Comment threads ───────────────────────────────────────────────────────────
  const focusThread = useCallback(
    (
      thread: CommentThread,
      ranges?: ReadonlyMap<string, { from: number; to: number }>,
    ) => {
      // A suggestion card may have no comments — fall back to the card's own id so it
      // still activates (and the editor scrolls to its anchor).
      setActiveId(thread.comments[0]?.id ?? thread.id);
      const v = editor.viewRef.current;
      if (v) {
        const pos = ranges
          ? reviewAnchorPos(thread, ranges)
          : tokenAnchorPos(thread, cards, anchorRangeByCardId);
        revealReviewAnchor(v, pos);
      }
    },
    [editor.viewRef, revealReviewAnchor, cards, anchorRangeByCardId],
  );

  const focusMobileReviewCard = useCallback(
    (
      card: SidebarCard,
      ranges: ReadonlyMap<string, { from: number; to: number }> = anchorRangeByCardId,
    ) => {
      setActiveId(card.comments[0]?.id ?? card.id);
      const v = editor.viewRef.current;
      if (!v) return;
      const pos = reviewAnchorPos(card, ranges);
      v.dispatch({
        effects: [
          ...unfoldDetailsEffects(v.state, pos),
          EditorView.scrollIntoView(pos, mobileReviewScrollOptions()),
        ],
      });
    },
    [editor.viewRef, anchorRangeByCardId],
  );

  const toggleSeen = useCallback(
    // `members`: the cards marked with it, for a whole group (#97).
    (card: SidebarCard, members: readonly SidebarCard[] = [card]) => {
      const wasSeen = members.every((c) => isCardSeen(c, seen, settings.author));
      const next = members.reduce((keys, c) => withCardSeen(keys, c, !wasSeen), seen);
      setSeen(next);
      if (!wasSeen) {
        // Just marked seen → advance to the NEXT still-unseen thread (inbox style):
        // select it + scroll its anchor into view, so review keeps flowing. Wrap to
        // the first unseen if none follow; clear when everything's caught up.
        const target = nextUnseenCard(cards, card.from, next, settings.author);
        setActiveId(target ? target.comments[0].id : null);
        const v = editor.viewRef.current;
        if (target && v) {
          const targetPos = tokenAnchorPos(target, cards, anchorRangeByCardId);
          if (commentRailWideEnough) revealReviewAnchor(v, targetPos);
          else {
            v.dispatch({
              effects: [
                ...unfoldDetailsEffects(v.state, targetPos),
                EditorView.scrollIntoView(targetPos, mobileReviewScrollOptions()),
              ],
            });
          }
        }
      }
    },
    [seen, settings.author, cards, editor.viewRef, commentRailWideEnough, revealReviewAnchor, anchorRangeByCardId],
  );

  // "Ready for you" in the agent pill (#119).
  const goToFirstOpen = useCallback(() => {
    const first = nextUnseenCard(cards, -1, seen, settings.author);
    if (!first) return;
    if (settings.commentRail === "hide") onChangeSettings({ commentRail: "auto" }); // it is what they asked to see
    if (commentRailWideEnough) focusThread(first);
    else focusMobileReviewCard(first);
  }, [cards, seen, settings.author, settings.commentRail, onChangeSettings, commentRailWideEnough, focusThread, focusMobileReviewCard]);

  // Focus a card from its text. A seen one that is hidden comes back into view, alone,
  // for as long as it is the active card.
  const openFromText = useCallback(
    (card: SidebarCard) => {
      if (!settings.showSeen && seenThreadIds.has(card.id)) setOpenedSeen((ids) => [...ids, card.id]);
      // On a phone its text goes above the sheet that shows the card.
      if (commentRailWideEnough) focusThread(card);
      else focusMobileReviewCard(card);
    },
    [settings.showSeen, seenThreadIds, commentRailWideEnough, focusThread, focusMobileReviewCard],
  );

  // Clicking comment-anchored highlighted text focuses its comment (same as the
  // dot) — the whole span is a target, not just the tiny glyph. A no-op for plain
  // highlights or normal prose, so it never interferes with cursor placement. A
  // suggestion's text does the same while its card is seen and hidden: that is the
  // only way back to it. An image is one target: it opens its thread, or is selected
  // whole for a comment. Returns whether the click opened a card.
  const focusCommentAtPoint = useCallback(
    (clientX: number, clientY: number, target: HTMLElement | null = null): boolean => {
      const v = editor.viewRef.current;
      if (!v) return false;
      const directFrom = Number(target?.closest<HTMLElement>("[data-comment-from]")?.dataset.commentFrom);
      if (Number.isFinite(directFrom)) {
        const direct = tokens.find((token) => isComment(token) && token.from === directFrom);
        const card = direct
          ? cards.find((candidate) => candidate.comments.some((comment) => comment.id === direct.id))
          : null;
        if (card) {
          openFromText(card);
          return true;
        }
      }
      if (target?.closest("button, .cm-crit-controls")) return false;
      const image = imageRangeAt(v, target);
      if (image) {
        const thread = imageThread(image, v.state.doc.toString(), tokens, threads);
        const card = thread && cards.find((c) => c.comments.some((cc) => cc.id === thread.comments[0].id));
        if (card) openFromText(card);
        else v.dispatch({ selection: { anchor: image.from, head: image.to } });
        return Boolean(card);
      }
      const pos = v.posAtCoords({ x: clientX, y: clientY });
      if (pos == null) return false;
      const hl = tokens.find((t) => t.type === "highlight" && pos >= t.from && pos <= t.to);
      const comment = hl && tokens.find((t) => isComment(t) && anchorHighlightFor(doc, t, [hl]));
      const card = comment
        ? cards.find((c) => c.comments.some((cc) => cc.id === comment.id))
        : cards.find(
            (c) =>
              c.kind === "suggestion" && pos >= c.suggestion.from && pos <= c.suggestion.to &&
              !settings.showSeen && seenThreadIds.has(c.id),
          );
      if (!card) return false;
      openFromText(card);
      return true;
    },
    [editor.viewRef, doc, tokens, threads, cards, openFromText, settings.showSeen, seenThreadIds],
  );

  // Put a seen card opened from its text away again, unless it holds an unposted reply.
  const hideOpenedSeen = useCallback(() => {
    const opened = activeCard && openedSeenIds.has(activeCard.id);
    if (opened && !cardHasDraft(activeCard.id)) setActiveId(null);
  }, [openedSeenIds, activeCard]);

  const onReadingAreaClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const inText = editor.viewRef.current?.dom.contains(target);
    if (inText && focusCommentAtPoint(e.clientX, e.clientY, target)) return;
    // A dot has already opened its card on mousedown.
    if (target.closest("[data-review-card], [data-toc], .cm-crit-comment-anchor, button, input, textarea, [role=menu]")) return;
    hideOpenedSeen();
  };

  // Jump to the first markup defect (leaking highlight, stray close, malformed
  // comment — anything the validator flags). Reuses the diagnostics memo — same
  // source as the pill count, so jump target and count can't disagree.
  const goToFirstIssue = useCallback(() => {
    const v = editor.viewRef.current;
    const first = diagnostics[0];
    if (v && first) {
      v.dispatch({
        effects: [
          ...unfoldDetailsEffects(v.state, first.from),
          EditorView.scrollIntoView(first.from, { y: "center" }),
        ],
      });
    }
  }, [editor.viewRef, diagnostics]);

  const printResult = useMemo(() => acceptedMarkdown(doc), [doc]);
  const requestPrint = useCallback(() => {
    if (!printResult.ok) {
      pushToast(
        `Fix ${printResult.diagnostics.length} markup issue${printResult.diagnostics.length === 1 ? "" : "s"} before exporting so review delimiters cannot leak into the PDF.`,
        "error",
      );
      goToFirstIssue();
      return;
    }
    void (async () => {
      const root = document.getElementById("acm-print-document");
      const pendingImages = root ? await waitForPrintImages(root) : [];
      if (pendingImages.length > 0) {
        pushToast(
          `${pendingImages.length} image${pendingImages.length === 1 ? " is" : "s are"} still loading and may be omitted from the PDF.`,
          "error",
        );
      }
      window.print();
    })();
  }, [goToFirstIssue, printResult, pushToast]);

  // Hard-wrap the prose to 88 columns (#10) — markup-safe (constructs are atomic,
  // so token ids and seen-state survive). A normal editor edit: saves + undoable.
  const wrapDoc = useCallback(() => {
    const v = editor.viewRef.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    const wrapped = hardWrap(cur, 88);
    if (wrapped !== cur) v.dispatch({ changes: dispatchableDiff(cur, wrapped) });
  }, [editor.viewRef]);

  const formatTableSource = useCallback(() => {
    const v = editor.viewRef.current;
    if (!v) return;
    const result = formatMarkdownTableAt(v.state, v.state.selection.main.head);
    if (result.status === "not-table") {
      pushToast("Place the cursor in a valid top-level Markdown table first.", "error");
      return;
    }
    if (result.status === "unchanged") {
      pushToast("This table source is already aligned.");
      return;
    }
    v.dispatch({ changes: result.change, scrollIntoView: true });
    pushToast("Table source aligned. Undo restores the previous spacing.");
  }, [editor.viewRef, pushToast]);

  const addFootnote = useCallback(() => {
    const v = editor.viewRef.current;
    if (!v) return;
    if (!insertFootnote(v)) pushToast("A footnote cannot go inside code, a link address, a comment or another footnote.", "error");
    v.focus();
  }, [editor.viewRef, pushToast]);

  // ── Command palette (⌘K) ──────────────────────────────────────────────────────
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Settings menu lives in the header but its open-state is lifted here so ⌘,
  // can toggle it (a keyboard handler can't reach the header's local state).
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Refresh the flagged-word count when the settings popover opens, so the Spelling
  // tab's "Review N flagged words" button is current without scanning every keystroke.
  useEffect(() => {
    if (settingsOpen && settings.spellcheck) refreshFlagged();
  }, [settingsOpen, settings.spellcheck, refreshFlagged]);
  // While the review/settings is open, re-scan when the engine notifies (it may
  // finish loading, or the variant/dictionary may change, after we first scanned) —
  // otherwise the count/modal can sit stale on an empty "all clear".
  useEffect(() => {
    if (!spellReviewOpen && !settingsOpen) return;
    return subscribeSpell(refreshFlagged);
  }, [spellReviewOpen, settingsOpen, refreshFlagged]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isHostKey(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (isPrintShortcut(e)) {
        e.preventDefault();
        requestPrint();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (mod && !e.shiftKey && !e.altKey && e.key === ",") {
        // ⌘, → Settings (Google-Docs/macOS convention). Some browsers reserve
        // ⌘, for their own preferences and will swallow it before we see it —
        // the cog and the ⌘K palette remain as fallbacks.
        e.preventDefault();
        setSettingsOpen((o) => !o);
      } else if (mod && !e.shiftKey && !e.altKey && e.key === "/") {
        // ⌘/ → keyboard-shortcuts cheat sheet (Google-Docs convention). When the
        // editor is focused its own keymap owns ⌘/ (and suppresses CodeMirror's
        // toggle-comment); this window branch covers focus being elsewhere.
        if (!editor.viewRef.current?.hasFocus) {
          e.preventDefault();
          setShortcutsOpen((o) => !o);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor.viewRef, requestPrint]);

  // Auto-heal EVERYTHING mechanical: nested comments flattened, comments trapped
  // in tracked changes moved out, multi-block anchors re-anchored on their final
  // block. A normal editor edit, so it saves cleanly and is undoable (Cmd+Z).
  const healAll = useCallback(() => {
    const v = editor.viewRef.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    const healed = healDocument(cur);
    if (healed !== cur) v.dispatch({ changes: dispatchableDiff(cur, healed) });
  }, [editor.viewRef]);

  // Heal ONE issue (from the per-issue review). Dispatches the MINIMAL ranged change
  // (not a whole-doc replace), so each heal is its own granular, undoable edit and
  // the page doesn't jump.
  const healOne = useCallback((from: number) => {
    const v = editor.viewRef.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    const healed = healOneNestedComment(cur, from);
    if (healed && healed !== cur) v.dispatch({ changes: dispatchableDiff(cur, healed) });
  }, [editor.viewRef]);

  const jumpTo = useCallback((from: number) => {
    const v = editor.viewRef.current;
    if (!v) return;
    v.dispatch({
      effects: [
        ...unfoldDetailsEffects(v.state, from),
        EditorView.scrollIntoView(from, { y: "center" }),
      ],
    });
  }, [editor.viewRef]);

  // Jump to a heading (TOC) — anchor it near the top, like Google Docs' outline.
  const jumpToHeading = useCallback((from: number) => {
    const v = editor.viewRef.current;
    if (!v) return;
    v.dispatch({
      effects: [
        ...unfoldDetailsEffects(v.state, from),
        EditorView.scrollIntoView(from, { y: "start", yMargin: 8 }),
      ],
    });
  }, [editor.viewRef]);

  const [reviewOpen, setReviewOpen] = useState(false);

  /** Put past threads back in the text (#108), and show the last one there. */
  const decidedRef = useRef(decided); // the toast of an earlier one puts back too
  decidedRef.current = decided;
  const putBack = useCallback(
    (events: readonly DecisionEvent[]) => {
      const v = editor.viewRef.current;
      if (!v) return;
      setToasts((ts) => ts.filter((t) => !t.action)); // an Undo from before is settled by this
      let last: { at: number; atEnd: boolean } | null = null;
      for (const event of events) {
        const edit = putBackEdit(v.state.doc.toString(), event, [...decidedRef.current, ...events]);
        if (!edit) continue;
        v.dispatch({ changes: edit });
        last = edit;
      }
      setReviewTab("open");
      if (!last) return;
      const text = v.state.doc.toString();
      const textTokens = scanTokens(text);
      const all = groupCards(textTokens, text);
      const card = all.find((c) => c.comments.some((comment) => comment.from === last.at));
      if (card) {
        // Seen comments may be hidden: this one shows until another is opened.
        if (!settings.showSeen && isCardSeen(card, seen, settings.author)) setOpenedSeen((ids) => [...ids, card.id]);
        (commentRailWideEnough ? focusThread : focusMobileReviewCard)(card, cardAnchorRanges(text, all, textTokens));
      }
      if (last.atEnd) pushToast("The words it was about are no longer in the document, so it is at the end.");
    },
    [editor.viewRef, settings.showSeen, settings.author, seen, commentRailWideEnough, focusThread, focusMobileReviewCard, pushToast],
  );

  const keptAt = useRef<number | null>(null);
  useEffect(() => {
    const v = editor.viewRef.current;
    if (!v || keptAt.current === null || undoDepth(v.state) >= keptAt.current) return;
    keptAt.current = null; // undone already: there is nothing left for the toast to take back
    setToasts((ts) => ts.filter((t) => !t.action));
  }, [doc, editor.viewRef]);

  /** Say where resolved threads went. Undo takes the change back, or, once something else was
   *  written, puts them back where they were. */
  const sayKept = useCallback(
    (events: readonly DecisionEvent[]) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const after = v.state.doc;
      const step = undoDepth(v.state);
      keptAt.current = step;
      const open = (text: string, event: DecisionEvent) => threadsLike(threadPlaces(text), eventPlace(event), event.comments ?? []);
      pushToast("Resolved. Kept in the Resolved list.", "info", {
        label: "Undo",
        run: () => {
          keptAt.current = null;
          if (v.state.doc.eq(after) && undoDepth(v.state) === step) undo(v);
          else {
            // Of several that say the same in one place, as many as are not back already.
            const back = new Map<string, number>();
            putBack(
              events.filter((event) => {
                const key = likeKey(event, event.comments ?? []);
                const left = back.get(key) ?? open(v.state.doc.toString(), event) - open(after.toString(), event);
                back.set(key, left - 1);
                return left <= 0;
              }),
            );
          }
        },
      });
    },
    [editor.viewRef, pushToast, putBack],
  );

  const resolveThread = useCallback(
    // `stay`: leave the page where it is, and no other card opened.
    (thread: CommentThread, stay = false) => {
      const v = editor.viewRef.current;
      if (!v) return;
      // Strip the whole anchor structure — outer `{==` opens, the highlight, and all
      // comment markers — leaving just the span prose (no orphaned highlight/mess).
      const content = v.state.doc.toString();
      const edit = resolveAnchorEdit(content, thread.from, thread.to);
      const event = threadResolveDecision(content, thread, settings.author, "gui");
      const [kept] = keepGroupTalk(content, [{ edits: [edit], events: [event] }]);
      v.dispatch({ changes: kept.edits, annotations: decisionAnnotations(kept.events) });
      sayKept(kept.events);
      if (stay) return;
      // Move on to the next card still in the rail (#43), read from the edited
      // buffer because every offset after the resolved span has shifted.
      const after = v.state.doc.toString();
      const afterTokens = scanTokens(after);
      const afterCards = groupCards(afterTokens, after);
      const afterRanges = cardAnchorRanges(after, afterCards, afterTokens);
      const seenIds = new Set(
        afterCards.filter((card) => isCardSeen(card, seen, settings.author)).map((card) => card.id),
      );
      const remaining = visibleReviewCards(afterCards, seenIds, settings.showSeen).sort((a, b) => a.from - b.from);
      const resolvedEnd = edit.from + edit.insert.length;
      const next = remaining.find((card) => card.from >= resolvedEnd) ?? remaining[0] ?? null;
      if (!next) setActiveId(null);
      else if (commentRailWideEnough) focusThread(next, afterRanges);
      else focusMobileReviewCard(next, afterRanges);
    },
    [editor.viewRef, settings.author, settings.showSeen, seen, focusThread, focusMobileReviewCard, commentRailWideEnough, sayKept],
  );

  // Resolve every note of a review group (#77) as ONE transaction (one undo), each
  // thread logged like a single Resolve.
  const resolveNoteGroup = useCallback(
    (groupId: string, unticked?: ReadonlySet<string>) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const content = v.state.doc.toString();
      const { edits, threads: resolved, skipped } = noteGroupResolveEdits(content, groupId, unticked);
      if (edits.length) {
        const events = resolved.map((thread) => threadResolveDecision(content, thread, settings.author, "gui"));
        const [kept] = keepGroupTalk(content, [{ edits, events }]);
        v.dispatch({ changes: kept.edits, annotations: decisionAnnotations(kept.events) });
        sayKept(kept.events);
        setActiveId(null);
      }
      if (skipped > 0) {
        pushToast(`${skipped} overlapping note thread${skipped === 1 ? " was" : "s were"} left open.`);
      }
    },
    [editor.viewRef, settings.author, pushToast, sayKept],
  );

  /** Settle a group of notes, or one whose edits cannot be applied, on these cards, in one step. */
  const resolveCards = useCallback(
    (ones: readonly SidebarCard[], group: string) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const content = v.state.doc.toString();
      const { edits, events } = settleGroup(content, ones, group, settings.author);
      v.dispatch({ changes: edits, annotations: decisionAnnotations(events) });
      sayKept(events);
    },
    [editor.viewRef, settings.author, sayKept],
  );

  // Delete a SINGLE comment (distinct from Resolve, which clears the whole anchor).
  // For a wrongly-inserted comment / one reply in a thread. If it's the only comment
  // on its anchor, also strip the highlight so no orphan is left.
  const deleteComment = useCallback(
    (comment: CommentToken) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const content = v.state.doc.toString();
      const { edits, event } = deleteFromGroup(content, commentDeletion(content, comment, settings.author, "gui"));
      v.dispatch({ changes: edits, annotations: decisionAnnotations([event]) });
      setActiveId(null);
    },
    [editor.viewRef, settings.author],
  );

  const editComment = useCallback(
    (comment: CommentToken, body: string) => {
      const v = editor.viewRef.current;
      if (!v) return false;
      const current = scanTokens(v.state.doc.toString()).find(
        (token): token is CommentToken => isComment(token) && token.id === comment.id,
      );
      if (!current) return false;
      const result = commentBodyEdit(current, body);
      if (!result.ok) {
        pushToast("A comment cannot be empty.", "error");
        return false;
      }
      v.dispatch({ changes: result.change });
      const fresh = scanTokens(v.state.doc.toString()).find(
        (token): token is CommentToken =>
          isComment(token) && token.from === result.change.from,
      );
      setActiveId(fresh?.id ?? null);
      return true;
    },
    [editor.viewRef, pushToast],
  );

  const editSuggestion = useCallback(
    (suggestion: CommentToken | SuggestionToken, proposal: string) => {
      const v = editor.viewRef.current;
      if (!v) return false;
      const current = scanTokens(v.state.doc.toString()).find(
        (token): token is CommentToken | SuggestionToken =>
          token.id === suggestion.id && (isComment(token) || isSuggestion(token)),
      );
      if (!current) return false;
      const result = suggestionProposalEdit(v.state.doc.toString(), current, proposal);
      if (!result.ok) {
        const message =
          result.reason === "invalid-markup"
            ? "That wording can't go in this suggestion. Leave out blank lines, headings, lists and CriticMarkup marks."
            : "This kind of suggestion has no editable proposed wording.";
        pushToast(message, "error");
        return false;
      }
      v.dispatch({ changes: result.change });
      const fresh = scanTokens(v.state.doc.toString()).find(
        (token) =>
          token.from === result.change.from && (isComment(token) || isSuggestion(token)),
      );
      setActiveId(fresh?.id ?? null);
      return true;
    },
    [editor.viewRef, pushToast],
  );

  const replyToThread = useCallback(
    (thread: CommentThread, text: string) => {
      const v = editor.viewRef.current;
      if (!v) return;
      // Insert the reply directly at the run's end so it stays adjacent (= same
      // thread). No leading space — adjacency is what groups it.
      const marker = formatComment(settings.author, text);
      v.dispatch({ changes: { from: thread.to, insert: marker } });
    },
    [editor.viewRef, settings.author],
  );

  // ⌘⇧↵ in the reply box: post the reply AND dismiss the thread (mark the whole
  // thread — including the just-added reply — seen), then advance to the next open
  // thread, like toggleSeen. Re-scanning the freshly-edited buffer means the seen
  // KEYS come from the real tokens, matching exactly what the sidebar derives (no
  // brittle reconstruction of the reply's parsed author/body).
  const replyAndSeen = useCallback(
    (card: SidebarCard, text: string, members: readonly SidebarCard[] = [card]) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const before = v.state.doc.toString();
      const places = groupCards(scanTokens(before), before).map((c) => c.from);
      v.dispatch({ changes: { from: card.to, insert: formatComment(settings.author, text) } });
      const content = v.state.doc.toString();
      const afterTokens = scanTokens(content);
      const afterCards = groupCards(afterTokens, content);
      const afterRanges = cardAnchorRanges(content, afterCards, afterTokens);
      // A reply adds no card, so its card keeps its place among them. Its offset can
      // move: the editor renumbers lists in the same step.
      const now = (c: SidebarCard) => afterCards[places.indexOf(c.from)] ?? c;
      const grown = now(card);
      const next = members.reduce((keys, c) => withCardSeen(keys, now(c), true), seen);
      setSeen(next);
      // Advance to the next still-unseen thread (inbox flow). Use the re-scanned
      // cards — ids/offsets shift after the insert.
      const target = nextUnseenCard(afterCards, grown.from, next, settings.author);
      setActiveId(target ? target.comments[0].id : null);
      if (target) {
        const targetPos = tokenAnchorPos(target, afterCards, afterRanges);
        if (commentRailWideEnough) revealReviewAnchor(v, targetPos);
        else {
          v.dispatch({
            effects: [
              ...unfoldDetailsEffects(v.state, targetPos),
              EditorView.scrollIntoView(targetPos, mobileReviewScrollOptions()),
            ],
          });
        }
      }
    },
    [editor.viewRef, settings.author, seen, revealReviewAnchor, commentRailWideEnough],
  );

  // One reply about a whole review group (#97), in the thread that holds its talk.
  const replyToGroup = useCallback(
    (groupId: string, text: string, markSeen: boolean) => {
      const card = groupThread(cards.filter((c) => !inLiteral(doc, c.from)), groupId); // not an example in code
      if (!card) return;
      const note = withNoteGroup(groupId, text);
      if (markSeen) replyAndSeen(card, note, cards.filter((c) => c.comments.some((cc) => groupOf.get(cc.id)?.id === groupId)));
      else replyToThread(card, note);
    },
    [cards, doc, groupOf, replyAndSeen, replyToThread],
  );

  // ── Guided review (#96) ─────────────────────────────────────────────────────
  const goToStop = useCallback((at: number | null) => {
    // Deciding an item lets go of the open card, and a reply half written in it stays.
    setActiveId(cardHoldsText() ? activeId : null);
    setGuideAt(at);
    if (at !== null) setGuideStarted(true);
  }, [activeId]);
  // One box for one reply: while it is written in the page, its card does not open beside it.
  const replyInPage = guiding && guideWriting ? (stops[guideAt].step.group ? groupReplyKey(stops[guideAt].step.group!) : (stops[guideAt].cards[0]?.id ?? null)) : null;
  const openTwice = replyInPage !== null && activeCard !== null && stops[guideAt!].cards.some((card) => card.id === activeCard.id);
  useLayoutEffect(() => {
    if (!openTwice) return;
    setActiveId(null);
    document.querySelector<HTMLElement>("[data-guided-item] textarea")?.focus();
  }, [openTwice, setActiveId]);
  const openStops = stops.filter((stop) => stop.state === "open").length;
  const startGuide = useCallback(() => {
    if (guiding) return; // already at an item, maybe with a reply half written
    const first = nextOpenStop(stops, -1);
    if (first === null) return;
    setGuidePutAway(null);
    localStorage.removeItem(guidePutAwayKey);
    goToStop(first);
  }, [guiding, stops, guidePutAwayKey, goToStop]);
  const putGuideAway = () => {
    setGuidePutAway(guideId);
    if (guideId) localStorage.setItem(guidePutAwayKey, guideId);
  };
  /** Go on to the next item, read from the text as it now is. One that is still open stays
   *  on show unless it is skipped: its edit was refused, or only some of a group went. */
  const goOnFrom = (at: number, skip: boolean) => {
    const v = editor.viewRef.current;
    if (!v || !guide) return;
    const text = v.state.doc.toString();
    const now = guideStops(guide, text, groupCards(scanTokens(text), text), settings.author);
    if (!skip && now[at].state === "open") {
      if (cardHoldsText()) setActiveId(activeId);
      return;
    }
    const next = nextOpenStop(now, at);
    goToStop(next);
    if (next !== null) return;
    const left = now.filter((stop) => stop.state === "open").length;
    pushToast(left > 0 ? `That was the last one. ${left} left open.` : "That was the last one.");
  };
  // Settled in another way while it is open (an undo elsewhere, the agent, a tab): pass on.
  const guideGone = guiding && !guideWriting && stops[guideAt].state === "settled";
  useEffect(() => {
    if (guideGone && guideAt !== null) goToStop(nextOpenStop(stops, guideAt));
  }, [guideGone, guideAt, stops, goToStop]);

  // Keep widget handlers fresh (they capture tokens for comment-click lookup).
  useEffect(() => {
    handlersRef.current = {
      onAccept: (from, to) => applyMutation(from, to, "accept"),
      onReject: (from, to) => applyMutation(from, to, "reject"),
      onSuggestionClick: (from) => {
        const card = cards.find(
          (c) => (c.kind === "suggestion" && c.suggestion.from === from) || c.comments.some((cc) => cc.from === from),
        );
        if (card) openFromText(card);
      },
      onCommentClick: (from) => {
        const hit = tokens.find((t) => isComment(t) && t.from === from);
        if (!hit) return;
        const card = cards.find((c) => c.comments.some((cc) => cc.id === hit.id));
        if (card) openFromText(card);
        else setActiveId(hit.id);
      },
      onAcceptSuggestion: (from) => {
        const hit = tokens.find((t): t is CommentToken => isComment(t) && t.from === from);
        if (hit) {
          runSuggestionEdit(
            hit,
            "accept",
            defaultApplyDiscussion,
          );
        }
      },
      onRejectSuggestion: (from) => {
        const hit = tokens.find((t): t is CommentToken => isComment(t) && t.from === from);
        if (hit) runSuggestionEdit(hit, "reject");
      },
    };
  }, [applyMutation, defaultApplyDiscussion, tokens, cards, commentRailWideEnough, focusThread, openFromText, runSuggestionEdit]);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const goToLastThread = () => {
      const v = editor.viewRef.current;
      const last = [...threads].sort((a, b) => a.from - b.from).at(-1);
      if (v && last) {
        const pos = tokenAnchorPos(last, cards, anchorRangeByCardId);
        v.dispatch({
          effects: [
            ...unfoldDetailsEffects(v.state, pos),
            EditorView.scrollIntoView(pos, { y: "center" }),
          ],
        });
      }
    };
    const format = (cmd: typeof toggleStrong) => () => {
      const v = editor.viewRef.current;
      if (!v) return;
      cmd(v);
      v.focus(); // the palette stole focus on open — hand it back to the editor
    };
    return [
      { id: "bold", label: "Bold selection", hint: `${MOD}B`, disabled: !hasSelection, run: format(toggleStrong) },
      { id: "italic", label: "Italic selection", hint: `${MOD}I`, disabled: !hasSelection, run: format(toggleEmphasis) },
      { id: "shortcuts", label: "Keyboard shortcuts", hint: `${MOD}/`, run: () => setShortcutsOpen(true) },
      { id: "print", label: "Print / save as PDF", hint: `${MOD}P`, run: requestPrint },
      { id: "wrap", label: "Hard-wrap prose to 88 columns", hint: "acm wrap", run: wrapDoc },
      { id: "format-table", label: "Format table source at cursor", disabled: settings.richPreview, run: formatTableSource },
      { id: "footnote", label: "Insert footnote", hint: "/footnote ↵", run: addFootnote },
      { id: "comment", label: "Comment on selection", hint: `${MOD}${ALT}M`, disabled: !hasSelection, run: openComposer },
      { id: "suggest", label: "Suggest replacement", hint: `${MOD}${ALT}S`, disabled: !hasSelection, run: openSuggestionComposer },
      { id: "put-away", label: "Put selection away for later", hint: `${MOD}${ALT}X`, disabled: !hasSelection, run: putSelectionAway },
      { id: "show-away", label: awayShown ? "Hide what is put away" : "Show what is put away", hint: String(away.passages.length || ""), run: toggleAway },
      { id: "send", label: "Send to agent", hint: SEND_KEYS, disabled: !agentAvailable(agentStatus), run: () => agentPill.current?.send() },
      ...(openStops > 0 ? [{ id: "guide", label: `Guided review: ${openStops} to go`, run: startGuide }] : []),
      { id: "last-thread", label: "Go to the last comment", disabled: threads.length === 0, run: goToLastThread },
      { id: "first-issue", label: "Jump to first markup issue", hint: diagnostics.length ? String(diagnostics.length) : undefined, disabled: diagnostics.length === 0, run: goToFirstIssue },
      { id: "theme-light", label: "Use light theme", disabled: settings.theme === "light", run: () => onChangeSettings({ theme: "light" }) },
      { id: "theme-warm", label: "Use warm white theme", disabled: settings.theme === "warm", run: () => onChangeSettings({ theme: "warm" }) },
      { id: "theme-dark", label: "Use dark theme", disabled: settings.theme === "dark", run: () => onChangeSettings({ theme: "dark" }) },
      { id: "theme-system", label: "Follow system theme", disabled: settings.theme === "system", run: () => onChangeSettings({ theme: "system" }) },
      { id: "page", label: settings.page ? "Disable page view" : "Enable page view", run: () => onChangeSettings({ page: !settings.page }) },
      { id: "lines", label: settings.lineNumbers ? "Hide line numbers" : "Show line numbers", run: () => onChangeSettings({ lineNumbers: !settings.lineNumbers }) },
      { id: "bionic", label: settings.bionic ? "Disable bionic reading" : "Enable bionic reading", run: () => onChangeSettings({ bionic: !settings.bionic }) },
      { id: "progressbar", label: settings.progressBar ? "Hide reading progress bar" : "Show reading progress bar", run: () => onChangeSettings({ progressBar: !settings.progressBar }) },
      { id: "rich-preview", label: settings.richPreview ? "Show raw Markdown source" : "Show rich preview", run: () => onChangeSettings({ richPreview: !settings.richPreview }) },
      { id: "seen", label: settings.showSeen ? "Hide seen comments" : "Show seen comments", run: () => onChangeSettings({ showSeen: !settings.showSeen }) },
      { id: "comment-edge", label: commentsEdgeVisible ? "Hide comments edge" : "Show comments edge", run: toggleCommentRail },
      { id: "comment-edge-auto", label: "Use automatic comments edge", disabled: settings.commentRail === "auto", run: () => onChangeSettings({ commentRail: "auto" }) },
      { id: "spellcheck", label: settings.spellcheck ? "Turn off spell check" : "Turn on spell check", run: () => onChangeSettings({ spellcheck: !settings.spellcheck }) },
      { id: "spell-review", label: "Review spelling", disabled: !settings.spellcheck, run: openSpellReview },
      { id: "toc", label: tocOpen ? "Hide table of contents" : "Show table of contents", run: () => setTocOpen((o) => !o) },
    ];
  }, [editor.viewRef, threads, cards, anchorRangeByCardId, wrapDoc, formatTableSource, addFootnote, hasSelection, openComposer, openSuggestionComposer, putSelectionAway, away.passages.length, awayShown, toggleAway, diagnostics.length, goToFirstIssue, requestPrint, settings, onChangeSettings, tocOpen, openSpellReview, commentsEdgeVisible, toggleCommentRail, agentStatus, openStops, startGuide]);


  // ── Right-click context menu ──────────────────────────────────────────────────
  const [menu, setMenu] = useState<MenuState | null>(null);
  const replyNonce = useRef(0);
  // A nonce-tagged reply request the sidebar consumes to open a thread's reply box.
  const [replyTarget, setReplyTarget] = useState<{ id: string; n: number } | null>(null);

  const requestReply = useCallback(
    (thread: CommentThread) => {
      replyNonce.current += 1;
      setReplyTarget({ id: thread.id, n: replyNonce.current });
      focusThread(thread);
    },
    [focusThread],
  );

  const openEditorMenu = useCallback(
    (e: React.MouseEvent) => {
      const v = editor.viewRef.current;
      if (!v) return;
      const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
      const image = imageRangeAt(v, e.target as Element);
      const tok = image
        ? tokens.find((t) => image.from >= t.from && image.to <= t.to)
        : pos == null ? undefined : tokens.find((t) => pos >= t.from && pos <= t.to);
      const imageComments = image && imageThread(image, v.state.doc.toString(), tokens, threads);
      let sel = v.state.selection.main;
      if (image && !imageComments && !(tok && isSuggestion(tok)) && !(sel.from <= image.from && sel.to >= image.to)) {
        v.dispatch({ selection: { anchor: image.from, head: image.to } });
        sel = v.state.selection.main;
      }
      const items: MenuItem[] = [];
      if (tok && isSuggestion(tok)) {
        items.push({ label: "Accept suggestion", onClick: () => acceptToken(tok) });
        items.push({ label: "Reject suggestion", danger: true, onClick: () => rejectToken(tok) });
      } else if (imageComments || (tok && isComment(tok))) {
        const thread = imageComments ?? threads.find((th) => th.comments.some((c) => c.id === tok?.id));
        if (thread) {
          items.push({ label: "Reply", onClick: () => requestReply(thread) });
          items.push({ label: "Resolve thread", danger: true, onClick: () => resolveThread(thread) });
        }
      } else {
        // Not on CriticMarkup — offer spelling fixes when the click lands on a
        // misspelled word, then the comment affordance if there's a selection.
        const hit = settings.spellcheck && pos != null ? misspelledWordAt(v, pos) : null;
        if (hit) {
          if (hit.suggestions.length) {
            items.push({ header: true, label: "Suggestions" });
            for (const s of hit.suggestions) {
              // Mirror the original word's case: ALL-CAPS → all-caps, Title → Title,
              // else as-is. So "TEH"→"THE", "Teh"→"The", "teh"→"the". The all-caps
              // test compares against toUpperCase() (not a \p{Lu}+ regex) so words
              // with apostrophes — "WE'ER"→"WE'RE" — still count as all-caps.
              const insert = hit.word === hit.word.toUpperCase()
                ? s.toUpperCase()
                : /^\p{Lu}/u.test(hit.word)
                  ? s.charAt(0).toUpperCase() + s.slice(1)
                  : s;
              items.push({ label: insert, onClick: () => v.dispatch({ changes: { from: hit.from, to: hit.to, insert } }) });
            }
          } else {
            items.push({ header: true, label: "No suggestions" });
          }
          items.push({ separator: true });
          items.push({ label: "Add to dictionary", onClick: () => addWord(hit.word) });
          items.push({ label: "Ignore", onClick: () => ignoreWord(hit.word) });
        }
        if (!sel.empty) {
          if (items.length) items.push({ separator: true });
          items.push({ label: "Add comment", onClick: () => openComposer() });
          items.push({ label: "Suggest replacement", onClick: () => openSuggestionComposer() });
          items.push({ label: "Put away", onClick: putSelectionAway });
        }
      }
      if (items.length === 0) return; // nothing actionable — let the native menu show
      e.preventDefault();
      e.stopPropagation(); // don't let the open-menu's window closer eat this one
      setMenu({ x: e.clientX, y: e.clientY, items });
    },
    [editor.viewRef, tokens, threads, acceptToken, rejectToken, resolveThread, requestReply, openComposer, openSuggestionComposer, putSelectionAway, settings.spellcheck, addWord],
  );

  const openCommentMenu = useCallback(
    (thread: CommentThread, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu({
        x: e.clientX,
        y: e.clientY,
        items: [
          { label: "Reply", onClick: () => requestReply(thread) },
          { label: "Resolve thread", danger: true, onClick: () => resolveThread(thread) },
        ],
      });
    },
    [requestReply, resolveThread],
  );

  // ── Review keyboard: Alt+↓/J next, Alt+↑/K prev, Alt+Y accept, Alt+N reject ───
  // Bails when focus is in the editor (a contenteditable DIV, not INPUT/TEXTAREA)
  // or any text field, so it can't hijack CodeMirror's own Alt-navigation or turn
  // a macOS Option-key keystroke into an accept/reject while the user is typing.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      // Escape puts away a seen card opened from its text, with the cursor in the text too.
      if (e.key === "Escape" && !e.defaultPrevented) hideOpenedSeen();
      if (editor.viewRef.current?.hasFocus || el?.isContentEditable || el?.closest(".cm-content")) {
        return;
      }

      // Plain ↓/↑ with a card selected step through the rail's cards (#43). Not
      // inside a dialog, menu or group list, where the arrows scroll or choose, nor after
      // the table of contents has used the key itself.
      if (
        (e.key === "ArrowDown" || e.key === "ArrowUp") && !e.defaultPrevented &&
        !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey &&
        !el?.closest("[role=dialog], [role=menu], [data-group-ui]")
      ) {
        const selected = visibleCards.some(
          (card) => card.id === activeId || card.comments.some((c) => c.id === activeId),
        );
        const next = selected ? stepReviewCard(visibleCards, activeId, e.key === "ArrowDown" ? 1 : -1) : null;
        if (next) {
          e.preventDefault();
          if (commentRailWideEnough) focusThread(next);
          else focusMobileReviewCard(next);
        }
        return;
      }

      if (!e.altKey) return;

      const ordered = [...tokens].sort((a, b) => a.from - b.from);
      if (ordered.length === 0) return;
      const idx = ordered.findIndex((t) => t.id === activeId);

      switch (e.code) {
        case "ArrowDown":
        case "KeyJ": {
          e.preventDefault();
          gotoToken(ordered[(idx + 1) % ordered.length] ?? ordered[0]);
          break;
        }
        case "ArrowUp":
        case "KeyK": {
          e.preventDefault();
          gotoToken(idx <= 0 ? ordered[ordered.length - 1] : ordered[idx - 1]);
          break;
        }
        case "KeyY": {
          const t = ordered[idx];
          if (t && isSuggestion(t)) {
            e.preventDefault();
            acceptToken(t);
          }
          break;
        }
        case "KeyN": {
          const t = ordered[idx];
          if (t && isSuggestion(t)) {
            e.preventDefault();
            rejectToken(t);
          }
          break;
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tokens, activeId, gotoToken, acceptToken, rejectToken, visibleCards, focusThread, focusMobileReviewCard, commentRailWideEnough, hideOpenedSeen]);

  // Cmd/Ctrl+S saves the DOCUMENT (flush the pending write) — not the browser's
  // "save page as HTML". The file is the source of truth; this is the manual save.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        flushNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flushNow]);

  // A click back into the document while the composer is open closes an empty
  // box, so its blue anchor mark does not stay painted over a selection that is
  // gone; a box with text stays (closesOnDocumentPointer).
  useEffect(() => {
    const container = editor.containerRef.current;
    if (!composing || !container) return;
    const onPointerDown = () => {
      if (closesOnDocumentPointer(draft)) cancelComposer();
    };
    container.addEventListener("pointerdown", onPointerDown);
    return () => container.removeEventListener("pointerdown", onPointerDown);
  }, [composing, draft, cancelComposer, editor.containerRef]);

  // ── Tell the editor which anchor highlights are active / seen ─────────────────
  // A highlight anchors a thread when its close abuts the thread's first comment.
  // We pass the highlight `from`s so the editor can style them (colourblind-safe).
  const anchorFromForThread = useCallback(
    (thread: CommentThread) =>
      tokens.find((t) => t.type === "highlight" && t.to === thread.from)?.from ?? null,
    [tokens],
  );
  const activeAnchorFrom = useMemo(() => {
    if (!activeId) return null;
    const t = threads.find((th) => th.comments.some((c) => c.id === activeId));
    return t ? anchorFromForThread(t) : null;
  }, [activeId, threads, anchorFromForThread]);
  // Anchor `from`s of every thread matching a predicate (skipping point comments
  // with no highlight) — shared by the seen and density passes below.
  const anchorFromsWhere = useCallback(
    (pred: (th: CommentThread) => boolean): number[] => {
      const out: number[] = [];
      for (const th of threads) {
        if (!pred(th)) continue;
        const f = anchorFromForThread(th);
        if (f != null) out.push(f);
      }
      return out;
    },
    [threads, anchorFromForThread],
  );
  const seenAnchorFroms = useMemo(
    () => anchorFromsWhere((th) => th.comments.every((c) => seen.has(commentKey(c)))),
    [anchorFromsWhere, seen],
  );
  // Density: anchors whose thread carries ≥2 comments read a shade heavier (the
  // GDocs "busier region = darker" cue; true overlapping ranges can't exist in
  // CriticMarkup, so thread depth is where annotation density actually shows).
  const busyAnchorFroms = useMemo(
    () => anchorFromsWhere((th) => th.comments.length >= 2),
    [anchorFromsWhere],
  );
  useEffect(() => {
    editor.setHighlightState({ active: activeAnchorFrom, seen: seenAnchorFroms, busy: busyAnchorFroms });
  }, [editor, activeAnchorFrom, seenAnchorFroms, busyAnchorFroms]);

  // (Inline SUGGEST rendering needs no push: the editor derives the anchored
  // pairs from the document itself — see suggestCardsField.)

  // With cards that are only hidden too: the sheet may hold a reply to their group.
  const mobileReview = !commentRailWideEnough && !composing && cards.length > 0 && settings.commentRail !== "hide";
  // Room below the document: for the margin cards past its end, or for its last lines to
  // scroll clear of the open sheet (the sheet's `max-h` in MobileCommentSheet).
  const mobileReach = mobileReview && activeCard ? "62vh" : null;
  const editorScrollReach = railExpanded && scrollReach ? `${scrollReach}px` : mobileReach;

  // What the buttons of a guided item do, each by the same path as on the item's own card.
  const guideActions = (at: number) => {
    const { step, ids, cards: mine } = stops[at];
    const card = mine[0];
    const edit = mine.flatMap((c) => c.comments).find((c) => ids.includes(c.id));
    /** A reply begun in the item's own card would go with it: that card is shown instead. */
    const beingWritten = () => {
      // With the last of a group its own card goes too.
      const groups = groupIdsOf(mine.flatMap((c) => c.comments)).filter((id) => cards.every((c) => mine.includes(c) || !groupIdsOf(c.comments).includes(id)));
      const held = groups.some((id) => cardHasDraft(`group:${id}`))
        ? mine[0]
        : mine.find((c) => cardHasDraft(c.id) || (c.id === activeCard?.id && cardHoldsText()));
      if (!held) return false;
      openFromText(held);
      pushToast("You have begun a reply in this comment. Send it or cancel it first.");
      return true;
    };
    const decide = (mode: "accept" | "reject") => () => {
      if (beingWritten()) return;
      const discussion = mode === "accept" ? defaultApplyDiscussion : "keep-discussion";
      if (step.group) runGroupEdit(step.group, mode, discussion);
      else if (card?.kind === "suggestion") (mode === "accept" ? acceptToken : rejectToken)(card.suggestion);
      else if (edit) runSuggestionEdit(edit, mode, discussion);
      goOnFrom(at, false);
    };
    return {
      onBegin: () => {
        if (beingWritten()) return false;
        // A suggested edit begun in the card is no reply: it goes on there.
        if (step.group || !card || unpostedFor(documentPath, card.id)?.mode !== "suggestion") return true;
        openFromText(card);
        pushToast("You have begun a suggested edit in this comment. Send it or cancel it first.");
        return false;
      },
      onApply: decide("accept"),
      onReject: decide("reject"),
      onDone: () => {
        if (beingWritten()) return;
        if (step.group) resolveCards(mine, step.group);
        else if (card?.kind === "comment") resolveThread(card, true);
        goOnFrom(at, false);
      },
      onReply: (text: string) => {
        if (step.group) replyToGroup(step.group, text, false);
        else if (card) replyToThread(card, text);
        goOnFrom(at, false);
      },
    };
  };

  // ── Mobile comment surface ────────────────────────────────────────────────────
  // On a phone the right-margin column is hidden (commentsVisible=false), so the
  // active thread/suggestion is shown in a bottom sheet instead. Navigation follows
  // the SAME filtered visible-card set as the desktop rail, including seen comments
  // when "Show seen" is enabled.
  const mobileCards = useMemo(
    () => [...visibleCards].sort((a, b) => a.from - b.from),
    [visibleCards],
  );
  const nextMobileCard = useMemo(() => {
    return nextVisibleReviewCard(mobileCards, activeCard);
  }, [mobileCards, activeCard]);

  return (
    <MentionContext value={mentions}>
    <div className="acm-workspace flex h-full flex-col bg-[var(--bg)]">
      <Header
        documentPath={documentPath}
        connected={connected}
        saveState={saveState}
        lastSavedAt={lastSavedAt}
        wordCount={wordCount}
        onWrap={wrapDoc}
        tocOpen={tocOpen}
        onToggleToc={() => setTocOpen((v) => !v)}
        putAway={away.passages.length > 0 || awayShown ? <PutAwayButton count={away.passages.length} open={awayShown} onToggle={toggleAway} /> : null}
        commentRailVisible={commentsEdgeVisible}
        commentsSurface={commentRailWideEnough ? "rail" : "sheet"}
        onToggleCommentRail={toggleCommentRail}
        settings={settings}
        onChangeSettings={onChangeSettings}
        authorLockedTo={authorLockedTo}
        settingsSaveError={settingsSaveError}
        onRetrySettings={onRetrySettings}
        settingsOpen={settingsOpen}
        onSetSettingsOpen={setSettingsOpen}
        onShowShortcuts={() => setShortcutsOpen(true)}
        onPrint={requestPrint}
        dictionary={dictionary}
        onAddWord={addWord}
        onRemoveWord={removeWord}
        flaggedCount={flagged.length}
        onOpenReview={() => {
          setSettingsOpen(false);
          openSpellReview();
        }}
        issues={{ count: diagnostics.length, fixable: fixableCount, onReview: () => setReviewOpen(true) }}
        agentControl={
          <AgentPill
            ref={agentPill}
            status={agentStatus}
            documentPath={documentPath}
            notifyEach={settings.notifyEachComment}
            onToggleNotifyEach={toggleNotifyEach}
            onFeedback={pushToast}
            saveStatus={saveStatusOf(saveState, hasUnsavedContent())}
            flushSave={flushNow}
            onReady={goToFirstOpen}
          />
        }
        toolbar={
          <FormatToolbar
            view={view}
            selectionTick={toolbarTick}
            hasSelection={hasSelection}
            onInsertLink={handleToolbarInsertLink}
            onInsertFootnote={addFootnote}
            onAddComment={openComposer}
            onMakeSuggestion={openSuggestionComposer}
          />
        }
      />

      <UnpostedStrip
        unposted={stranded}
        onDiscard={(key) => {
          dropUnposted(documentPath, key);
          setDiscards((n) => n + 1);
        }}
      />

      {/* Reading-progress bar — sits flush under the header, grows left→right as
          you scroll the document. Transparent track (nothing shows at the top of
          a doc that doesn't scroll); the accent fill is the indicator. Toggle in
          Settings → Display / the ⌘K palette. */}
      {settings.progressBar ? (
        <div className="h-[3px] shrink-0 overflow-hidden" aria-hidden="true">
          <div
            className="h-full bg-[var(--accent)]"
            style={{ width: `${readProgress * 100}%` }}
          />
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {awayShown ? <PutAwayDrawer passages={away.passages} onBack={putPassageBack} onDelete={deletePassage} onClose={toggleAway} /> : null}
        {placeInList ? <PutAwayInList place={placeInList} passages={away.passages} onBack={putPassageBack} onDelete={deletePassage} /> : null}
        {/* Reading area: full-width 3-column symmetric grid so the page stays
            dead centre on wide viewports when the comment rail opens or closes,
            and shifts only the minimum needed at intermediate widths. */}
        <div
          ref={readingRef}
          onClick={onReadingAreaClick}
          className={`flex min-w-0 flex-1 ${settings.page ? "bg-[var(--desk)]" : "bg-[var(--panel)]"}`}
        >
          <div
            className="grid min-w-0 w-full transition-[grid-template-columns] duration-200 ease-out"
            style={{
              gridTemplateColumns: readingGridColumns(railExpanded, railTrack),
            }}
          >
            <Toc
              view={view}
              headings={headings}
              pinned={tocOpen}
              onClose={() => setTocOpen(false)}
              onJump={jumpToHeading}
            />
            <main className="relative col-start-2 min-w-0 overflow-hidden">
              <div
                ref={editor.containerRef}
                className="h-full w-full"
                onContextMenu={openEditorMenu}
                style={
                  editorScrollReach
                    ? ({ ["--acm-scroll-reach" as string]: editorScrollReach })
                    : undefined
                  }
              />
              {!composing && !activePopover ? (
                <SelectionActions
                  view={view}
                  selection={selectionRange}
                  onAddComment={openComposer}
                  onMakeSuggestion={openSuggestionComposer}
                  onPutAway={putSelectionAway}
                  provenance={selectionProvenance}
                  provenanceLoading={selectionProvenanceLoading}
                />
              ) : null}
              {activePopover && settings.richPreview ? (
                <InlineEditPopover
                  view={view}
                  popover={activePopover}
                  onClose={closePopover}
                />
              ) : null}
            </main>
            {railSurfaceMounted ? (
              <aside
                className={`col-start-3 w-full min-w-0 justify-self-start transition-opacity duration-200 ${
                  railExpanded
                    ? "overflow-x-visible overflow-y-clip opacity-100"
                    : "pointer-events-none overflow-hidden opacity-0"
                }`}
                style={{ maxWidth: railTrack }}
                aria-hidden={!railExpanded}
              >
                <div className="flex h-full flex-col" style={{ width: railTrack }}>
                  {past.length > 0 && !composing ? (
                    <ReviewTabs
                      tab={showResolved ? "resolved" : "open"}
                      open={visibleCards.length}
                      resolved={past.length}
                      onTab={(tab) => {
                        setActiveId(null);
                        setReviewTab(tab);
                      }}
                    />
                  ) : null}
                  {showResolved ? (
                    <div className="min-h-0 flex-1 overflow-y-auto">
                      <ResolvedList past={past} content={doc} author={settings.author} onPutBack={({ event }) => putBack([event])} />
                    </div>
                  ) : null}
                  {/* Kept while the other list shows, with a reply that is being written. */}
                  <div
                    className={showResolved ? "hidden" : "relative min-h-0 flex-1"}
                    style={past.length > 0 && !composing ? ({ "--status-top": "-2.125rem" } as React.CSSProperties) : undefined} // beside the tabs
                  >
                  <CommentSidebar
                    documentPath={documentPath}
                    followOpenBoxes={followOpenBoxes}
                    spotOfToken={spotOfToken}
                    view={view}
                    cards={cards}
                    richPreview={settings.richPreview}
                    activeId={activeId}
                    seenIds={seenThreadIds}
                    showSeen={settings.showSeen}
                    openedSeenIds={openedSeenIds}
                    onAnswering={setAnswering}
                    replyInPage={replyInPage}
                    onReplyClosed={hideInactiveSeen}
                    unseenCount={unseenCount}
                    author={settings.author}
                    onToggleSeen={toggleSeen}
                    repositionKey={repositionKey}
                    replyTarget={replyTarget}
                    onResolveThread={resolveThread}
                    onDeleteComment={deleteComment}
                    onEditComment={editComment}
                    onEditSuggestion={editSuggestion}
                    onReply={replyToThread}
                    onReplyAndSeen={replyAndSeen}
                    onReplyToGroup={replyToGroup}
                    onSuggestEdit={(t, proposal) => replyAndSeen(t, `SUGGEST: ${proposal}`)}
                    agentAvailable={agentAvailable(agentStatus)}
                    notifyEachComment={settings.notifyEachComment}
                    onAskAgent={(t) => {
                      replyAndSeen(t, EDIT_REQUEST_TEXT);
                      const feedback = askFeedback(agentStatus, settings.notifyEachComment);
                      pushToast(feedback.message, feedback.kind);
                    }}

                    anchoredCardIds={anchoredCardIds}
                    anchorRangeByCardId={anchorRangeByCardId}
                    onApplySuggestion={(c) =>
                      runSuggestionEdit(
                        c,
                        "accept",
                        defaultApplyDiscussion,
                      )
                    }
                    onApplyAndResolveSuggestion={(c) =>
                      runSuggestionEdit(c, "accept", "resolve-thread")
                    }
                    onRejectSuggestionEdit={(c) => runSuggestionEdit(c, "reject")}
            onPutAwayDeletion={putDeletionAway}
                    applicableSuggestionIds={applicableSuggestionIds}
                    suggestionAnchorTextById={suggestionAnchorTextById}
                    groupOf={groupOf}
                    groupTalkOf={groupTalkOf}
                    groupMembersOf={groupMembersOf}
                    groupNotesOf={groupNotesOf}
                    onGroupResolveNotes={resolveNoteGroup}
                    onGroupEdit={(groupId, mode, unticked) =>
                      runGroupEdit(
                        groupId,
                        mode,
                        mode === "accept" ? defaultApplyDiscussion : "keep-discussion",
                        unticked,
                      )
                    }
                    onGroupApplyAndResolve={(groupId, unticked) =>
                      runGroupEdit(groupId, "accept", "resolve-thread", unticked)
                    }
                    onLocate={locateSpan}
                    onAcceptSuggestion={(c) => c.kind === "suggestion" && acceptToken(c.suggestion)}
                    onRejectSuggestion={(c) => c.kind === "suggestion" && rejectToken(c.suggestion)}
                    onFocusThread={focusThread}
                    onCardContextMenu={openCommentMenu}
                    composerOpen={composing}
                    composerKind={composerKind}
                    composerDraft={draft}
                    composerAnchored={composerAnchored}
                    onComposerDraftChange={setDraft}
                    onPostComment={() => postComment(false)}
                    onPostCommentSeen={() => postComment(true)}
                    onCancelComposer={cancelComposer}
                    onContentExtent={(px) => setScrollReach((p) => (Math.abs(p - px) > 2 ? px : p))}
                  />
                  </div>
                </div>
              </aside>
            ) : null}
          </div>
        </div>
      </div>

      {view && guiding ? (
        <GuidedItem
          view={view}
          stops={stops}
          at={guideAt}
          kind={stopKind(stops[guideAt], applicableSuggestionIds)}
          onGo={goToStop}
          onLeave={() => goToStop(null)}
          onSkip={() => goOnFrom(guideAt, true)}
          onWriting={setGuideWriting}
          documentPath={documentPath}
          spotOfToken={spotOfToken}
          {...guideActions(guideAt)}
        />
      ) : null}
      {guide && !guiding && openStops > 0 && guidePutAway !== guideId && !composing && !(mobileReview && activeCard) ? (
        <GuidedOffer
          author={guide.author}
          total={stops.length}
          left={openStops}
          started={guideStarted}
          onStart={startGuide}
          onDismiss={putGuideAway}
        />
      ) : null}

      {reviewOpen ? (
        <HealReview
          content={doc}
          issues={healIssues}
          brokenTotal={diagnostics.length}
          fixableTotal={fixableCount}
          onHealOne={healOne}
          onHealAll={healAll}
          onJump={jumpTo}
          onJumpManual={goToFirstIssue}
          onClose={() => setReviewOpen(false)}
        />
      ) : null}

      {paletteOpen ? <CommandPalette actions={paletteActions} onClose={() => setPaletteOpen(false)} /> : null}

      {/* Mobile: the right-margin column is hidden (too narrow), so the active
          thread/suggestion lives in a bottom sheet, with a floating entry button
          to open the first unseen comment when nothing's focused. */}
      {!commentRailWideEnough && composing ? (
        <MobileCommentComposer
          kind={composerKind}
          draft={draft}
          anchored={composerAnchored}
          onDraftChange={setDraft}
          onPost={() => postComment(false)}
          onPostDone={() => postComment(true)}
          onCancel={cancelComposer}
        />
      ) : null}
      {mobileReview ? (
        <>
          <MobileCommentSheet
            followOpenBoxes={followOpenBoxes}
            spotOfToken={spotOfToken}
            documentPath={documentPath}
            active={activeCard}
            groups={activeGroups}
            onGroupEdit={(groupId, mode) =>
              runGroupEdit(groupId, mode, mode === "accept" ? defaultApplyDiscussion : "keep-discussion")
            }
            onGroupResolveNotes={resolveNoteGroup}
            onReplyToGroup={replyToGroup}
            groupMember={(id) => cards.find((c) => groupIdsOf(c.comments).includes(id) && !inLiteral(doc, c.from)) ?? null}
            isThere={(id) => cards.some((c) => c.id === id)}
            activeSeen={activeCard !== null && seenThreadIds.has(activeCard.id)}
            unseenCount={unseenCount}
            resolvedCount={past.length}
            onShowResolved={() => {
              setActiveId(null);
              setReviewTab("resolved");
            }}
            author={settings.author}
            richPreview={settings.richPreview}
            nextOpen={nextMobileCard}
            onClose={() => setActiveId(null)}
            onGoTo={openFromText}
            onReply={replyToThread}
            onReplyAndSeen={replyAndSeen}
            onResolveThread={resolveThread}
            onEditComment={editComment}
            onEditSuggestion={editSuggestion}
            onSuggestEdit={(t, proposal) => replyAndSeen(t, `SUGGEST: ${proposal}`)}
            onToggleSeen={toggleSeen}
            onApplySuggestion={(c) =>
              runSuggestionEdit(
                c,
                "accept",
                defaultApplyDiscussion,
              )
            }
            onApplyAndResolveSuggestion={(c) =>
              runSuggestionEdit(c, "accept", "resolve-thread")
            }
            onRejectSuggestionEdit={(c) => runSuggestionEdit(c, "reject")}
            onPutAwayDeletion={putDeletionAway}
            applicableSuggestionIds={applicableSuggestionIds}
            suggestionAnchorTextById={suggestionAnchorTextById}
            onAcceptSuggestion={(c) => c.kind === "suggestion" && acceptToken(c.suggestion)}
            onRejectSuggestion={(c) => c.kind === "suggestion" && rejectToken(c.suggestion)}
          />
          {!activeCard && !guiding && !showResolved && mobileCards.length > 0 ? (
            <button
              type="button"
              onClick={() => nextMobileCard && focusMobileReviewCard(nextMobileCard)}
              className="fixed bottom-3 left-3 z-30 flex items-center gap-1.5 rounded-full bg-[var(--accent)] py-2 pl-3 pr-3.5 text-[13px] font-medium text-[var(--panel)] shadow-lg"
              title="Open comments"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
              {mobileReviewEntryLabel(mobileCards.length, unseenCount)}
            </button>
          ) : null}
        </>
      ) : null}

      {!commentRailWideEnough && showResolved && settings.commentRail !== "hide" ? (
        <ResolvedSheet
          past={past}
          content={doc}
          author={settings.author}
          onPutBack={({ event }) => putBack([event])}
          onClose={() => setReviewTab("open")}
        />
      ) : null}
      {past.length > 0 && !showResolved && !composing && settings.commentRail !== "hide" && (commentRailWideEnough ? !railNeeded : !hasVisibleCards) ? (
        <button
          type="button"
          onClick={() => setReviewTab("resolved")}
          className={`fixed z-30 rounded-full border border-[var(--line-strong)] bg-[var(--panel)] text-[13px] font-medium tabular-nums ${commentRailWideEnough ? "right-3 top-[4.25rem] px-3 py-1 text-[var(--muted)] hover:text-[var(--ink)]" : "bottom-3 left-3 min-h-11 px-4 text-[var(--ink)] shadow-lg"}`}
        >
          {past.length} resolved
        </button>
      ) : null}

      {shortcutsOpen ? <ShortcutsOverlay onClose={() => setShortcutsOpen(false)} /> : null}
      {spellReviewOpen ? (
        <SpellingReview
          words={flagged}
          suggest={suggestFor}
          onFix={fixSpelling}
          onAdd={addWord}
          onIgnore={ignoreWord}
          onClose={() => setSpellReviewOpen(false)}
        />
      ) : null}

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      {/* Not over the sheet of a comment on a phone. */}
      {commentRailWideEnough || !activeCard ? <RoundsChart points={rounds} /> : null}
      <ToastStack toasts={toasts} onDismiss={dismissToast} place={commentRailWideEnough ? "corner" : activeCard !== null || showResolved ? "under-header" : "above-buttons"} />
      <PrintDocument
        result={printResult}
        style={settings.printStyle}
        alternateSides={settings.printAlternateSides}
      />
    </div>
    </MentionContext>
  );
}
