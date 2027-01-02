// Whether a review is settling (#109): a small line in the corner, of what was open at each
// Send and now. Pressed, it opens with every point named. Shape and words carry it, not colour.

import { useState } from "react";
import type { RoundPoint } from "../lib/types";

/** More than this many points are too close together to name; the newest are the ones asked about. */
const SHOWN = 8;

/** What the line says, in words. */
export function roundsSummary(points: readonly RoundPoint[]): { headline: string; detail: string } {
  const now = points[points.length - 1];
  const before = points[points.length - 2];
  const peak = Math.max(...points.map((p) => p.open));
  const headline =
    now.open === 0 ? "Nothing open any more"
    : now.closed > now.opened ? `Settling: ${peak} open, now ${now.open}`
    : now.closed < now.opened ? `Opening up: ${before.open} open, now ${now.open}`
    : `Holding at ${now.open} open`;
  const words = now.words - before.words;
  const wordsSaid = words === 0 ? "no change in length" : `${Math.abs(words)} ${Math.abs(words) === 1 ? "word" : "words"} ${words < 0 ? "fewer" : "more"}`;
  const since = now.round === null ? `Since you sent round ${before.round}` : `From round ${before.round} to ${now.round}`;
  return { headline, detail: `${since}: ${now.closed} closed, ${now.opened} new, ${wordsSaid}.` };
}

function Line({ points, width, height, plain = false }: { points: readonly RoundPoint[]; width: number; height: number; plain?: boolean }) {
  const side = plain ? 4 : 18;
  const top = plain ? 4 : 24;
  const foot = plain ? 4 : 26;
  const peak = Math.max(1, ...points.map((p) => p.open));
  const x = (i: number) => side + (i * (width - 2 * side)) / (points.length - 1);
  const y = (open: number) => height - foot - (open / peak) * (height - foot - top);
  const last = points.length - 1;
  return (
    <svg width={width} height={height} aria-hidden="true" className="shrink-0">
      {plain ? null : <line x1={4} x2={width - 4} y1={y(0)} y2={y(0)} stroke="var(--line-strong)" />}
      <polyline points={points.map((p, i) => `${x(i)},${y(p.open)}`).join(" ")} fill="none" stroke="var(--ink)" strokeWidth={plain ? 1.6 : 2} strokeLinejoin="round" />
      {points.map((p, i) =>
        plain ? (
          i === last ? <circle key={i} cx={x(i)} cy={y(p.open)} r={3} fill="var(--ink)" /> : null
        ) : (
          <g key={i}>
            <circle cx={x(i)} cy={y(p.open)} r={4} fill={i === last ? "var(--ink)" : "var(--panel)"} stroke="var(--ink)" strokeWidth={2} />
            <text x={x(i)} y={y(p.open) - 10} textAnchor="middle" fontSize={13} fontWeight={600} fill="var(--ink)">{p.open}</text>
            <text x={x(i)} y={height - 7} textAnchor="middle" fontSize={12} fill="var(--muted)">{p.round === null ? "Now" : `R${p.round}`}</text>
          </g>
        ),
      )}
    </svg>
  );
}

export default function RoundsChart({ points }: { points: readonly RoundPoint[] }) {
  const [open, setOpen] = useState(false);
  if (points.length < 2) return null;
  const shown = points.slice(-SHOWN);
  const { headline, detail } = roundsSummary(points);
  const now = shown[shown.length - 1];
  const card = "border border-[var(--line-strong)] bg-[var(--panel)] text-[var(--ink)] shadow-lg";
  return (
    <div
      className="fixed bottom-3 right-3 z-30 flex flex-col items-end gap-2"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }}
    >
      {open ? (
        <section aria-label="Is this review settling?" className={`${card} w-[300px] rounded-xl px-4 pb-3 pt-3`}>
          <div className="flex items-start gap-2">
            <h2 className="min-w-0 flex-1 text-[14px] font-semibold leading-snug">{headline}</h2>
            <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="-mr-1.5 -mt-1 flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--line)] pointer-coarse:h-11 pointer-coarse:w-11">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </div>
          <Line points={shown} width={266} height={132} />
          <p className="sr-only">{shown.map((p) => `${p.round === null ? "Now" : `Round ${p.round}`}: ${p.open} open`).join(", ")}</p>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--muted)]">Comments in the document each time you pressed Send, seen ones too. {detail}</p>
        </section>
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        aria-label={headline}
        title={headline}
        onClick={() => setOpen(!open)}
        className={`${card} flex min-h-8 items-center gap-2.5 rounded-full px-3.5 text-[13px] pointer-coarse:min-h-11`}
      >
        <Line points={shown} width={56} height={20} plain />
        {/* On a phone the button for the comments says the number already. */}
        <span className="max-sm:hidden"><b className="tabular-nums">{now.open}</b> open</span>
      </button>
    </div>
  );
}
