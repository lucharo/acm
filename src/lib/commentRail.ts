import type { CommentRailMode } from "./viewSettings";
import type { CritToken, SidebarCard } from "./types";
import { anchorHighlightFor } from "./criticmarkup";

/** Reading-area track geometry (CSS px).
 *  PAGE_TRACK_WIDTH wraps the 720px `.cm-content` sheet with 10px of desk room
 *  on each side for the sheet shadow and scrollbar without opening a wide void
 *  between the page and the comment cards. */
export const PAGE_TRACK_WIDTH = 740;
export const RAIL_TRACK_WIDTH = 320;
export const CARD_LEFT = 10;
export const CARD_CONNECTOR_Y = 20;
export const CONNECTOR_TEXT_GAP = 10;

/** The comment cards' width beside the page in a reading area this wide; 0 where the page
 *  would be too narrow for reading, and they go in the sheet at the bottom. In another
 *  program's side panel the cards are narrower and stay beside the page for longer: there the
 *  sheet would cover most of the document. */
export function railTrackWidth(readingWidth: number, hosted: boolean): number {
  if (readingWidth >= 800) return RAIL_TRACK_WIDTH;
  return hosted && readingWidth >= 560 ? 284 : 0;
}

/** 3-column symmetric reading grid: keeps `<main>` dead centre on wide viewports
 *  (`W >= PAGE_TRACK_WIDTH + 2 * RAIL_TRACK_WIDTH`) with 0px shift when the
 *  comment rail opens or closes, shifts only the minimum necessary at
 *  intermediate widths, and shrinks `<main>` cleanly down to the mobile cutoff. */
export function readingGridColumns(railExpanded: boolean, railTrack = RAIL_TRACK_WIDTH): string {
  const rightMin = railExpanded ? `${railTrack}px` : "0px";
  return `minmax(0, 1fr) minmax(0, ${PAGE_TRACK_WIDTH}px) minmax(${rightMin}, 1fr)`;
}

export interface VisualLineRect {
  top: number;
  bottom: number;
  right: number;
  width: number;
}

/** Rightmost x coordinate for the connector origin on the anchor's visual line:
 *  starts right after the last visible content on that same wrapped visual line
 *  (never drawing through intervening prose), clamped to `maxRight`. */
export function visualLineEndX(
  lineRects: ReadonlyArray<VisualLineRect>,
  anchorTop: number,
  anchorBottom: number,
  anchorRight: number,
  fallbackRight: number,
  maxRight: number,
): number {
  let contentEnd = -Infinity;
  for (const r of lineRects) {
    if (r.width <= 0) continue;
    const overlap = Math.min(r.bottom, anchorBottom) - Math.max(r.top, anchorTop);
    if (overlap > 2) contentEnd = Math.max(contentEnd, r.right);
  }
  const baseRight = contentEnd > -Infinity ? Math.max(anchorRight, contentEnd) : fallbackRight;
  return Math.min(maxRight, baseRight + CONNECTOR_TEXT_GAP);
}

/** SVG path connecting the visual line's end (`startX, startY`) to the active
 *  card (`endX, endY`). Runs strictly horizontal while level — and when
 *  vertically offset, stays horizontal out to `pageEdgeX` so the curve bends
 *  only in the desk gap, never across neighbouring lines of prose. */
export function connectorPath(
  startX: number,
  startY: number,
  pageEdgeX: number,
  endX: number,
  endY: number,
): string {
  if (Math.abs(endY - startY) <= 0.5) {
    return `M ${startX} ${startY} L ${endX} ${endY}`;
  }
  const bendStart = Math.max(startX, Math.min(pageEdgeX, endX));
  const midX = bendStart + (endX - bendStart) * 0.5;
  if (bendStart > startX + 0.5) {
    return `M ${startX} ${startY} L ${bendStart} ${startY} C ${midX} ${startY}, ${midX} ${endY}, ${endX} ${endY}`;
  }
  return `M ${startX} ${startY} C ${midX} ${startY}, ${midX} ${endY}, ${endX} ${endY}`;
}

export interface MeasuredCard {
  id: string;
  anchorY: number;
  startX: number;
  height: number;
}

export interface CardLayout {
  anchorY: number; // document-space Y of the anchored visual line midpoint
  cardY: number; // document-space Y of the card top (after greedy stacking)
  startX: number; // sidebar-local X where the connector starts
}

/** Place cards alongside their anchored visual lines with non-destructive
 *  magnetic focus: resting cards stack downward with `bubbleGap`, while the
 *  active card floats level with its own anchor line (`cardY + connectorOffsetY === anchorY`
 *  unless clamped at `minTop`). The active card never covers its own `headers` (the cards
 *  of its groups, #97): with them right above it, they float together. */
export function layoutSidebarCards(
  measured: ReadonlyArray<MeasuredCard>,
  activeItemId: string | null,
  opts?: { bubbleGap?: number; minTop?: number; connectorOffsetY?: number; headerIds?: readonly string[] },
): Map<string, CardLayout> {
  const bubbleGap = opts?.bubbleGap ?? 16;
  const minTop = opts?.minTop ?? 8;
  const connectorOffsetY = opts?.connectorOffsetY ?? CARD_CONNECTOR_Y;
  const sorted = [...measured].sort((a, b) => a.anchorY - b.anchorY);
  const next = new Map<string, CardLayout>();

  let prevBottom = -Infinity;
  for (const m of sorted) {
    const idealTop = Math.max(minTop, m.anchorY - connectorOffsetY);
    const greedyY = Math.max(idealTop, prevBottom + bubbleGap);
    prevBottom = greedyY + (m.height || 80);
    const active = m.id === activeItemId;
    next.set(m.id, { anchorY: m.anchorY, cardY: active ? idealTop : greedyY, startX: m.startX });
  }
  const active = activeItemId ? next.get(activeItemId) : undefined;
  let top = minTop;
  for (const header of active ? sorted.filter((m) => opts?.headerIds?.includes(m.id)) : []) {
    top = Math.max(top, header.anchorY - connectorOffsetY);
    next.set(header.id, { ...next.get(header.id)!, cardY: top });
    top += (header.height || 80) + bubbleGap;
    active!.cardY = Math.max(active!.cardY, top);
  }
  return next;
}

/** Visible document-offset range each sidebar card anchors to, so vertical
 *  alignment measures the first visual line of the highlighted span (or inline
 *  suggestion) rather than the trailing comment delimiter. Point comments, empty
 *  highlights and standalone block insertions are omitted so callers fall back
 *  to `card.from`. */
export function cardAnchorRanges(
  doc: string,
  cards: readonly SidebarCard[],
  tokens: CritToken[],
): Map<string, { from: number; to: number }> {
  const ranges = new Map<string, { from: number; to: number }>();
  for (const card of cards) {
    if (card.kind === "comment") {
      const root = card.comments[0];
      if (!root) continue;
      const hl = anchorHighlightFor(doc, root, tokens);
      if (hl?.type === "highlight" && hl.to - hl.from > 6) {
        ranges.set(card.id, { from: hl.from + 3, to: hl.to - 3 });
      }
    } else if (!card.standalone && card.suggestion.to - card.suggestion.from > 6) {
      ranges.set(card.id, { from: card.suggestion.from + 3, to: card.suggestion.to - 3 });
    }
  }
  return ranges;
}

/** Resolved document offset for revealing or scrolling to a review card/thread:
 *  matches the anchor start used by `CommentSidebar` layout (`hl.from + 3` for
 *  a highlight-anchored thread, `suggestion.from + 3` for an inline suggestion,
 *  otherwise `item.from`), so activating a multi-line anchor always brings its
 *  active card into view rather than stopping at the trailing `{>>`. */
export function reviewAnchorPos(
  item: { id: string; from: number },
  anchorRanges?: ReadonlyMap<string, { from: number; to: number }>,
): number {
  return anchorRanges?.get(item.id)?.from ?? item.from;
}

/** Resolved anchor offset for jumping to any CriticMarkup token or thread
 *  (e.g. Alt+J / Alt+K, comment dot click, inbox advance): finds the containing
 *  sidebar card — handling replies on multi-line highlights and replies on
 *  suggestions as well as root comments — and returns the same anchor start
 *  `CommentSidebar` lays out at, falling back to `token.from`. */
export function tokenAnchorPos(
  token: { id: string; from: number },
  cards: readonly SidebarCard[],
  anchorRanges?: ReadonlyMap<string, { from: number; to: number }>,
): number {
  const card = cards.find(
    (c) => c.id === token.id || c.comments.some((comment) => comment.id === token.id),
  );
  return card ? reviewAnchorPos(card, anchorRanges) : token.from;
}

/** Space the editor keeps above an "Added" card, inside its block (`.cm-crit-block` in
 *  editor/theme.ts), so that the margin card's top edge lines up with the card's. */
export const ADDED_CARD_INSET = 10;

interface MeasuredBlock {
  readonly top: number;
  readonly height: number;
  readonly length: number;
  readonly widget?: unknown;
  readonly type?: unknown;
}

/** The "Added" card inside the editor's line at an added block. CodeMirror measures that
 *  line as the card plus an empty line above and below it, so the line's own top is in the
 *  gap over the card. The card stands in for the added text, unlike a page break above it,
 *  which stands in for nothing. Falls back to the line where no card is drawn (raw mode). */
export function addedCardBlock(line: MeasuredBlock): MeasuredBlock {
  const parts: readonly MeasuredBlock[] = Array.isArray(line.type) ? line.type : [];
  return parts.find((part) => part.widget && part.length > 0) ?? line;
}

/** The status pill is a viewport control, while review cards track document
 * scroll. Hide the pill whenever a card occupies its corner; the card is then
 * already visible, so the pill's jump action is redundant until scrolling
 * clears that space. */
export function commentStatusOccluded(
  cardBounds: Array<{ top: number; bottom: number }>,
): boolean {
  const statusTop = 4;
  const statusBottom = 44;
  return cardBounds.some(({ top, bottom }) => top < statusBottom && bottom > statusTop);
}

/** Resolve the persisted preference against current review state. Authoring is
 * always explicit, so opening a composer temporarily reveals its rail even when
 * the passive comment edge is hidden. */
export function commentRailExpanded(
  mode: CommentRailMode,
  hasVisibleCards: boolean,
  composing: boolean,
): boolean {
  if (composing) return true;
  if (mode === "show") return true;
  if (mode === "hide") return false;
  return hasVisibleCards;
}

/** State represented by the global comments-edge toggle. On narrow layouts the
 * desktop rail is absent, but the mobile review surface is still the same edge. */
export function commentEdgeVisible(
  mode: CommentRailMode,
  railWideEnough: boolean,
  railExpanded: boolean,
  hasVisibleCards: boolean,
): boolean {
  if (railWideEnough) return railExpanded;
  return mode !== "hide" && hasVisibleCards;
}

/** The part of an element the rail's wheel forwarding needs: its vertical scroll
 *  state, whether its CSS lets it scroll (overflow-y auto/scroll), and its parent. */
export interface WheelBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollable: boolean;
  parent: WheelBox | null;
}

/** The rail forwards wheel and trackpad scrolling to the document, because cards
 *  have no scroll of their own. A scrollable region INSIDE a card (a group's member
 *  list, a long reply draft) must keep the wheel while it still has room to move in
 *  that direction, or it can never scroll (#67). Walks from the event target up its
 *  parents; the caller's adapter ends the chain at the rail. */
export function innerScrollerTakesWheel(target: WheelBox | null, deltaY: number): boolean {
  for (let box = target; box; box = box.parent) {
    if (!box.scrollable || box.scrollHeight <= box.clientHeight + 1) continue;
    if (deltaY < 0 && box.scrollTop > 0) return true;
    if (deltaY > 0 && box.scrollTop + box.clientHeight < box.scrollHeight - 1) return true;
  }
  return false;
}

/** The card one step from the active one, in document order, wrapping at both
 *  ends: the rail's ↑/↓ keys and the status pill's arrows (#43). With no active
 *  card, ↓ opens the first and ↑ the last. Null when there is nowhere to go. */
export function stepReviewCard(
  cards: readonly SidebarCard[],
  activeId: string | null,
  direction: 1 | -1,
): SidebarCard | null {
  const ordered = [...cards].sort((a, b) => a.from - b.from);
  if (ordered.length === 0) return null;
  const index = ordered.findIndex(
    (card) => card.id === activeId || card.comments.some((comment) => comment.id === activeId),
  );
  if (index < 0) return direction > 0 ? ordered[0] : ordered[ordered.length - 1];
  if (ordered.length === 1) return null;
  return ordered[(index + direction + ordered.length) % ordered.length];
}

/** Whether travelling to a card must scroll its anchor to the middle of the view
 *  (#43). An anchor already in the upper three quarters stays put, so clicking a
 *  visible card does not move the page; one near the bottom edge, above the top
 *  or off-screen is centred, because the active card floats at its anchor line
 *  and needs room below it. Screen coordinates. */
export function anchorNeedsCentring(
  anchorTop: number,
  anchorBottom: number,
  viewTop: number,
  viewBottom: number,
): boolean {
  const comfortableBottom = viewTop + (viewBottom - viewTop) * 0.75;
  return anchorTop < viewTop + 24 || anchorBottom > comfortableBottom;
}
