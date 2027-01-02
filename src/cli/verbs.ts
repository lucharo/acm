// ── acm agent verbs (CLI layer) ────────────────────────────────────────────────
// The blessed surface for agents to edit a doc from the shell — thin wrappers over
// the pure core in lib/agentEdits, adding the I/O envelope every mutating verb needs:
//   read → SNAPSHOT (safety net) → transform → write → VERIFY (re-parse + report).
// Anchoring is by unique text match (offset-safe, fails on ambiguity). Direct file
// edits and the HTTP API stay available for one-offs; these verbs are for the common
// review ops so agents don't hand-roll a script per batch.

import type { AgentProgress } from "../lib/types";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { snapshot } from "../server/snapshot";
import { liveInstances, probeInstanceState, isConnectionRefused } from "../server/instances";
import { readDocText, writeDocText } from "../server/docText";
import { listHistory, showVersion, recordHistory } from "../server/history";
import { readConfig, updateConfig } from "../server/config";
import {
  AmbiguityError,
  appendEdit,
  replyEdit,
  anchoredCommentEdit,
  suggestionEdit,
  groupReplyEdit,
  groupReplyMarker,
  addSuggestionsAt,
  type SuggestionAt,
  decisionEdit,
  groupDecisionEdits,
  resolveEdit,
  threadsSummary,
  findPending,
  findThread,
  suggestionWhitespaceWarning,
  addedCommentRaws,
  writeProblems,
  type RangedEdit,
  type WriteProblem,
} from "../lib/agentEdits";
import { combinePlans, type Plan } from "../lib/agentRound";
import { additionEdit, assertMarkupKept, directEdit, gluedAdditionWarning, rewordEdits } from "../lib/agentSuggest";
import {
  applicableSuggestionIds,
  applyRangedEdits,
  canonicalizeCommentMarker,
  groupCards,
  hardWrap,
  suggestionGroupId,
  healDocument,
  scanTokens,
  validateMarkup,
} from "../lib/criticmarkup";
import { keepGroupTalk, liveComments, noteGroupId } from "../lib/commentGroups";
import { loadSpellEngine } from "./spellEngine";
import type { SpellEngine } from "./spellEngine";
import { matchCase } from "../lib/spellModel";
import type { SpellVariant } from "../lib/viewSettings";
import { seenStateForDocument } from "../lib/seenState";
import { importDocument } from "./docxImport";
import { servedDocumentMessage, servedOwnerOf } from "./agentListen";
import {
  appendDecisionEvents,
  listDecisionEvents,
  readDecisionHistory,
} from "../server/decisions";
import { storeDecisionRecoveryEvents } from "../server/decisionRecovery";
import { documentUpdateLockPath, withFileUpdateLock } from "../server/fileLock";
import {
  decisionEventsAcknowledged,
  inlineSuggestionDecision,
  rebaseDecisionEventsForCommit,
  structuredSuggestionDecision,
  structuredSuggestionGroupDecisions,
  threadResolveDecision,
  undecidedRemovals,
  type DecisionEvent,
} from "../lib/decision";
import { formatPastThread, pastThreads } from "../lib/pastThreads";
import { merge3 } from "../lib/merge";
import { recordProvenanceWrite } from "../server/provenance";
import { agentAuthor } from "./agentListen";
import { applySendState, wakeSettings } from "../server/agentWake";
import { guideStep, guideStops, type Guide, type GuideStep } from "../lib/guide";
import { readGuide, writeGuide } from "../server/guide";

const VERBS = new Set(["reply", "apply", "comment", "suggest", "accept", "reject", "resolve", "threads", "wrap", "import", "heal", "history", "decisions", "restore", "spell", "status", "guide"]);
export function isAgentVerb(cmd?: string): boolean {
  return !!cmd && VERBS.has(cmd);
}

interface Flags {
  doc?: string;
  author?: string;
  group?: string;
  batch?: string;
  json: boolean;
  resolved: boolean;
  reply: boolean;
  yourTurn: boolean;
  clear: boolean;
  /** `acm suggest`: what to do instead of replacing a span. */
  mode?: SuggestMode;
  check: boolean;
  positional: string[];
}
const SUGGEST_MODES = ["after", "edit", "direct"] as const;
type SuggestMode = (typeof SUGGEST_MODES)[number];
const VALUE_FLAGS = ["doc", "author", "group", "batch"] as const;
/** Options that can't be read. */
class UsageError extends Error {}

/** Flags take `--flag value` or `--flag=value` (#102). Any other `--word` is a
 *  usage error, never a stray positional: a mistyped `--doc` must not silently
 *  write to ACM_DOC instead. After a bare `--`, every word is positional, so
 *  text that looks like an option (`acm suggest -- "--verbose" …`) still works. */
function parseFlags(argv: string[]): Flags {
  const f: Flags = { json: false, reply: false, yourTurn: false, resolved: false, check: false, clear: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      f.positional.push(...argv.slice(i + 1));
      break;
    }
    const eq = /^--([a-z]+)=([\s\S]*)$/.exec(a);
    const name = eq ? eq[1] : a.startsWith("--") ? a.slice(2) : null;
    if (name !== null && (VALUE_FLAGS as readonly string[]).includes(name)) {
      const value = eq ? eq[2] : argv[++i];
      // A missing value must not fall back to ACM_DOC / the default author.
      if (value === undefined || value === "" || (!eq && (value.startsWith("--") || value === "-r"))) {
        throw new UsageError(`acm: --${name} needs a value (--${name} <value> or --${name}=<value>)`);
      }
      f[name as (typeof VALUE_FLAGS)[number]] = value;
    } else if (a === "--json") f.json = true;
    else if (a === "--resolved") f.resolved = true;
    else if (a === "--reply" || a === "-r") f.reply = true;
    else if (a === "--your-turn") f.yourTurn = true;
    else if (a === "--clear") f.clear = true;
    else if (a === "--check") f.check = true;
    else if ((SUGGEST_MODES as readonly (string | null)[]).includes(name) && !eq) {
      if (f.mode && f.mode !== name) {
        throw new UsageError(`acm: --${f.mode} and --${name} can't go together`);
      }
      f.mode = name as SuggestMode;
    } else if (/^--[a-z]/i.test(a)) {
      throw new UsageError(`acm: unknown option "${a.split("=")[0]}" (options: --doc --author --group --batch --json --reply --your-turn --resolved --after --edit --direct --check --clear; put \`--\` before text that starts with --)`);
    } else f.positional.push(a);
  }
  return f;
}
async function docPathFrom(f: Flags): Promise<string> {
  const p = f.doc ?? process.env.ACM_DOC;
  if (p) return resolve(p);
  // No explicit doc → the one open in the running editor (instance registry).
  // Exactly one live instance resolves; several is ambiguous — never guess.
  // Probe each candidate's port too: a recycled PID can impersonate a dead
  // server, but it won't answer /api/doc. An UNREACHABLE candidate (probe timed
  // out — possibly alive but slow) makes resolution ambiguous the same way a
  // second live editor does: dropping it could pick the WRONG document.
  const registered = (await liveInstances()).filter((entry) => !entry.auxiliary && !entry.proxied);
  const states = await Promise.all(registered.map(probeInstanceState));
  const unreachable = registered.filter((_, i) => states[i] === "unreachable");
  if (unreachable.length > 0) {
    console.error("acm: an ACM editor did not answer its port (busy machine?) — pass --doc <file.md> rather than guessing:");
    for (const e of unreachable) console.error(`  :${e.port} → ${e.doc} (unreachable)`);
    console.error("  (if an editor is actually gone, remove its entry from ~/.config/acm/instances.json)");
    process.exit(1);
  }
  const live = registered.filter((_, i) => states[i] === "live");
  if (live.length === 1) {
    console.error(`acm: using ${live[0].doc} (open in ACM on :${live[0].port})`);
    return live[0].doc;
  }
  if (live.length > 1) {
    console.error("acm: multiple ACM editors running — pass --doc <file.md> (or set ACM_DOC):");
    for (const e of live) console.error(`  :${e.port} → ${e.doc}`);
    process.exit(1);
  }
  console.error("acm: no document — pass --doc <file.md>, set ACM_DOC, or open the doc in ACM first");
  process.exit(1);
}

/** The live ACM server serving `docPath`, if one is open (pid-alive + answers its
 *  port). When present, agent writes go THROUGH it so they merge with the human's
 *  in-editor edits instead of racing the file (issue #38). An owner whose probe
 *  timed out (rather than refused) still counts: the editor may be alive but slow
 *  (loaded machine), so the write must still route through it (or fail), never
 *  fall back to a direct write that could clobber unsaved human edits. */
async function liveServerFor(
  docPath: string,
): Promise<{ port: number; doc: string; proxied?: boolean } | null> {
  // Compare canonical paths (#99): a symlinked directory or a relative path that
  // resolves through a link names the same file, and must still find its editor.
  // `doc` is the editor's own spelling, which its routes check `documentPath` against.
  const want = canonicalPath(docPath);
  // An editor registered under the exact spelling asked for comes first, so two
  // editors on one file through different links never route to the wrong one.
  const owners = (await liveInstances())
    .filter((e) => canonicalPath(e.doc) === want)
    .sort((a, b) => Number(b.doc === docPath) - Number(a.doc === docPath));
  // A running `acm serve` (ADR-0007) owns its document even when it listens on an
  // address other than loopback, where the probe below would read it as dead.
  const served = owners.find((e) => e.proxied);
  if (served) return { port: served.port, doc: served.doc, proxied: true };
  let unreachable: { port: number; doc: string } | null = null;
  for (const e of owners) {
    const state = await probeInstanceState(e);
    if (state === "live") return { port: e.port, doc: e.doc };
    if (state === "unreachable" && unreachable === null) unreachable = { port: e.port, doc: e.doc };
  }
  return unreachable;
}

/** The sent state of `docPath`'s live editor: the keys of the waiting threads the
 *  person has handed over. `null` means the file is the whole truth and everything
 *  waiting is the agent's turn — no editor is open on the document, an `acm serve`
 *  owns it (its agents never write past the identity gate anyway), or the editor is
 *  older than this field and so hands work over the old, immediate way.
 *  An editor that IS there but does not answer gives an EMPTY set, not `null`: a
 *  slow or erroring editor must never turn a comment the person is still writing
 *  into the agent's turn. */
async function sentThreadKeys(docPath: string): Promise<Set<string> | null> {
  const live = await liveServerFor(docPath);
  if (!live || live.proxied) return null;
  const url = `http://127.0.0.1:${live.port}/api/agent`;
  let failure = "no answer";
  // Two tries: on a loaded machine a live editor can miss a short budget.
  for (const budget of [3_000, 10_000]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(budget) });
      if (!res.ok) {
        failure = `HTTP ${res.status}`;
        continue;
      }
      const body = (await res.json()) as { sentKeys?: unknown } | null; // a cut-off body is a failed try
      if (!body || !Array.isArray(body.sentKeys)) return null; // an editor from before this field
      return new Set(body.sentKeys.filter((k): k is string => typeof k === "string"));
    } catch (error) {
      failure = (error as Error).message;
    }
  }
  console.error(
    `acm: the editor on :${live.port} did not answer what has been sent to the agent (${failure}); ` +
      `threads are listed as not sent yet until it does`,
  );
  return new Set();
}

const steps = (n: number) => `${n} step${n === 1 ? "" : "s"}`;

/** Have an open editor show the guide just written. One that can't be told reads it when
 *  its page is next opened, so that is no failure. */
async function announceGuide(docPath: string): Promise<void> {
  const live = await liveServerFor(docPath);
  if (!live) return;
  const told =
    !live.proxied &&
    (await fetch(`http://127.0.0.1:${live.port}/api/guide`, { method: "POST", signal: AbortSignal.timeout(10_000) })
      .then((res) => res.ok && !!res.headers.get("content-type")?.includes("json"))
      .catch(() => false));
  if (!told) console.error("acm guide: the open page shows it once it is reloaded");
}

/** The file's real path (symlinks resolved), or the resolved path when it doesn't exist. */
function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

async function persistDecisionEventsViaServer(
  port: number,
  documentPath: string,
  events: readonly DecisionEvent[],
): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ documentPath, decisionEvents: events }),
      signal: AbortSignal.timeout(Number(process.env.ACM_AGENT_WRITE_TIMEOUT_MS) || 10_000),
    });
    const body = (await res.json().catch(() => null)) as
      | { audit?: { status?: unknown; decisionEventIds?: unknown } }
      | null;
    return (
      res.ok &&
      body?.audit?.status === "persisted" &&
      Array.isArray(body.audit.decisionEventIds) &&
      body.audit.decisionEventIds.length === events.length &&
      body.audit.decisionEventIds.every((id, index) => id === events[index].id)
    );
  } catch {
    return false;
  }
}

export async function rollBackUnauditedLiveWrite(
  port: number,
  documentPath: string,
  before: string,
  proposed: string,
  committed: string,
): Promise<boolean> {
  const inverse = merge3(before, proposed, committed);
  if (!inverse.clean) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/agent-write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base: committed,
        content: inverse.result,
        documentPath,
        author: "acm-cli",
        operation: "audit rollback",
        decisionEvents: [],
      }),
      signal: AbortSignal.timeout(Number(process.env.ACM_AGENT_WRITE_TIMEOUT_MS) || 10_000),
    });
    const body = (await res.json().catch(() => null)) as
      | { version?: number; content?: string }
      | null;
    return res.ok && typeof body?.version === "number";
  } catch {
    return false;
  }
}

export interface DirectAuditRecovery {
  status: "stored" | "failed";
  decisionEventIds: string[];
  message?: string;
}

export interface DirectAuditFailure {
  status: "audit-failed";
  restored: boolean;
  message: string;
  retainedForAuditConsistency?: true;
  auditRecovery?: DirectAuditRecovery;
}

export type DirectWriteResult =
  | { status: "written"; content: string }
  | { status: "conflict"; content: string }
  | DirectAuditFailure;

export interface DirectWriteIdentity {
  author: string;
  operation?: string;
  source?: "agent" | "restore";
}

export function directAuditFailureGuidance(result: DirectAuditFailure): string[] {
  if (result.retainedForAuditConsistency) {
    const recovery = result.auditRecovery;
    return [
      "  document was retained because its decision-history state could not be safely reversed",
      recovery?.status === "stored"
        ? "  missing decision evidence was queued for retry by the next ACM editor; do not restore the backup"
        : `  missing decision evidence could not be queued: ${recovery?.message ?? "unknown recovery failure"}; do not restore the backup`,
    ];
  }
  return [
    result.restored
      ? "  document was restored; no review decision was applied"
      : "  CRITICAL: document rollback also failed; restore the pre-edit backup before continuing",
  ];
}

export async function writeDirectWithAudit(
  documentPath: string,
  before: string,
  proposed: string,
  decisionEvents: readonly DecisionEvent[],
  persistDecisionEvents: (
    docPath: string,
    events: readonly DecisionEvent[],
  ) => Promise<{ appended: number }> = appendDecisionEvents,
  identity: DirectWriteIdentity = { author: "Agent", operation: "agent edit" },
): Promise<DirectWriteResult> {
  let undecided: DecisionEvent[] = [];
  const result = await withFileUpdateLock<DirectWriteResult>(
    documentUpdateLockPath(documentPath),
    `document ${documentPath}`,
    async () => {
      const current = await readDocText(documentPath);
      const merged = merge3(proposed, before, current);
      if (!merged.clean) return { status: "conflict", content: current };
      const committedDecisionEvents = rebaseDecisionEventsForCommit(
        decisionEvents,
        { base: before, mine: proposed, theirs: current, committed: merged.result },
      );
      undecided = undecidedRemovals(current, merged.result, committedDecisionEvents, identity.author, "cli");
      await writeDocText(documentPath, merged.result);
      const recordCommittedProvenance = async () => {
        try {
          await recordProvenanceWrite(documentPath, current, merged.result, {
            author: identity.author.trim() || "Agent",
            source: identity.source ?? "agent",
            timestamp: new Date().toISOString(),
            operation: identity.operation ?? "agent edit",
          }, committedDecisionEvents);
        } catch {
          // Markdown remains authoritative; a later editor can start a fresh baseline.
        }
      };
      if (committedDecisionEvents.length === 0) {
        await recordCommittedProvenance();
        return { status: "written", content: merged.result };
      }

      try {
        await persistDecisionEvents(documentPath, committedDecisionEvents);
        await recordCommittedProvenance();
        return { status: "written", content: merged.result };
      } catch (initialError) {
        const readPersistedIds = async (): Promise<Set<string> | null> => {
          try {
            return new Set(
              (await listDecisionEvents(documentPath)).map((event) => event.id),
            );
          } catch {
            return null;
          }
        };
        const allPersisted = (ids: Set<string> | null): boolean =>
          ids !== null && committedDecisionEvents.every((event) => ids.has(event.id));
        const anyPersisted = (ids: Set<string> | null): boolean =>
          ids === null || committedDecisionEvents.some((event) => ids.has(event.id));

        let persistedIds = await readPersistedIds();
        if (allPersisted(persistedIds)) {
          await recordCommittedProvenance();
          return { status: "written", content: merged.result };
        }

        const initialPersistedIds = persistedIds;
        const missingEvents = initialPersistedIds === null
          ? committedDecisionEvents
          : committedDecisionEvents.filter((event) => !initialPersistedIds.has(event.id));
        let auditError: unknown = initialError;
        let retrySucceeded = false;
        try {
          await persistDecisionEvents(documentPath, missingEvents);
          retrySucceeded = true;
        } catch (retryError) {
          auditError = retryError;
        }

        persistedIds = await readPersistedIds();
        if (allPersisted(persistedIds) || (retrySucceeded && persistedIds === null)) {
          await recordCommittedProvenance();
          return { status: "written", content: merged.result };
        }
        if (retrySucceeded) {
          auditError = new Error("Decision history retry did not persist every decision event.");
        }
        if (anyPersisted(persistedIds)) {
          const missingRecoveryEvents = persistedIds === null
            ? committedDecisionEvents
            : committedDecisionEvents.filter((event) => !persistedIds.has(event.id));
          let auditRecovery: DirectAuditRecovery;
          try {
            await storeDecisionRecoveryEvents(documentPath, missingRecoveryEvents);
            auditRecovery = {
              status: "stored",
              decisionEventIds: missingRecoveryEvents.map((event) => event.id),
            };
          } catch (recoveryError) {
            auditRecovery = {
              status: "failed",
              decisionEventIds: missingRecoveryEvents.map((event) => event.id),
              message: (recoveryError as Error).message,
            };
          }
          await recordCommittedProvenance();
          return {
            status: "audit-failed",
            restored: false,
            message: (auditError as Error).message,
            retainedForAuditConsistency: true,
            auditRecovery,
          };
        }

        let restored = false;
        try {
          const committed = await readDocText(documentPath);
          const inverse = merge3(current, merged.result, committed);
          if (inverse.clean) {
            await writeDocText(documentPath, inverse.result);
            restored = true;
          }
        } catch {
          // The pre-edit snapshot remains the last recovery route.
        }
        return {
          status: "audit-failed",
          restored,
          message: (auditError as Error).message,
        };
      }
    },
  );
  const stayed = result.status === "written" || (result.status === "audit-failed" && !result.restored);
  if (stayed && undecided.length > 0) {
    // Not a decision, so unlike one it never undoes the write it came with.
    try {
      await persistDecisionEvents(documentPath, undecided);
    } catch (error) {
      console.error(`acm: warning: the removed comments could not be recorded: ${(error as Error).message}`);
    }
  }
  return result;
}

export async function runAgentVerb(cmd: string, argv: string[]): Promise<void> {
  let f: Flags;
  try {
    f = parseFlags(argv);
    checkMode(cmd, f);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
  const author = f.author ?? agentAuthor();

  if (f.clear && cmd !== "guide") {
    console.error(`acm ${cmd}: --clear goes with acm guide only`);
    process.exit(1);
  }
  if (f.check && cmd !== "heal") {
    console.error(`acm ${cmd}: --check goes with acm heal only`);
    process.exit(1);
  }

  // ── Import: docx → CriticMarkup .md — the ONE verb that needs no ACM_DOC ────
  if (cmd === "import") {
    await runImport(f);
    return;
  }

  // ── Spell: list / add / replace — its own sub-dispatch (add needs no doc) ────
  if (cmd === "spell") {
    await runSpell(f, author);
    return;
  }

  const docPath = await docPathFrom(f);

  // ── History: the git shadow record (server records; these read/restore) ──────
  if (cmd === "history") {
    const n = f.positional[0] ? Number(f.positional[0]) : 20;
    const entries = await listHistory(docPath, Number.isFinite(n) && n > 0 ? n : 20);
    if (entries.length === 0) {
      console.log("acm history: no history yet — it builds while an ACM server is editing this doc");
      return;
    }
    for (const e of entries) console.log(e);
    console.log(`\nrestore with: acm restore <sha>  (snapshots the current doc first)`);
    return;
  }
  if (cmd === "decisions") {
    const n = f.positional[0] ? Number(f.positional[0]) : 20;
    const limit = Number.isFinite(n) && n > 0 ? n : 20;
    const history = await readDecisionHistory(docPath);
    const events = history.decisionEvents.slice(-limit).reverse();
    if (f.json) {
      console.log(
        JSON.stringify(
          {
            decisionEvents: events,
            ...(history.issues.length > 0 ? { decisionHistoryIssues: history.issues } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }
    for (const issue of history.issues) {
      console.error(`acm decisions: warning: ${issue.message}`);
    }
    if (events.length === 0) {
      console.log("acm decisions: no review decisions recorded for this document");
      return;
    }
    for (const event of events) {
      const target = `${event.target.kind}:${event.target.id}`;
      const about = event.anchor || event.paragraph;
      const anchor = about ? ` — ${about.slice(0, 60)}` : "";
      console.log(`${event.timestamp}  ${event.actor}  ${event.action}  ${target}${anchor}`);
    }
    return;
  }
  if (cmd === "restore") {
    const ref = f.positional[0];
    if (!ref) {
      console.error("usage: acm restore <ref>   (refs from `acm history`)");
      process.exit(1);
    }
    const content = await showVersion(docPath, ref);
    if (content === null) {
      console.error(`acm restore: ${ref} not found in the history (see \`acm history\`)`);
      process.exit(1);
    }
    // Through commitWrite like every verb (#100): snapshot first, then the live
    // editor's merge and cursor guard when one owns the doc, else the locked direct
    // write. Recorded in the history first, so the restore itself is reversible.
    const before = await readDocText(docPath);
    await recordHistory(docPath, "pre-restore");
    await commitWrite(docPath, before, content, "restore", `doc restored to ${ref}`, [], author, "restore");
    return;
  }

  if (cmd === "status") {
    const [state, note] = f.positional;
    if ((state !== "working" && state !== "ready") || f.positional.length > 2) {
      console.error('usage: acm status working ["<what you are doing>"] | acm status ready');
      process.exit(1);
    }
    // Only the open page shows it, so with none there is nothing to do, and nothing wrong.
    const live = await liveServerFor(docPath);
    if (!live || live.proxied) {
      console.error(
        live
          ? `acm status: ${docPath} is open through acm serve, whose page does not show this`
          : `acm status: no editor is open on ${docPath}, so there is no page to show it on`,
      );
      return;
    }
    const res = await fetch(`http://127.0.0.1:${live.port}/api/agent/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-ACM-Agent": "1" },
      body: JSON.stringify({ documentPath: live.doc, author, state, note }),
      signal: AbortSignal.timeout(10_000),
    }).catch((error: Error) => error);
    if (res instanceof Error || !res.ok || !res.headers.get("content-type")?.includes("json")) {
      const why = res instanceof Error ? res.message : res.ok ? "it is older than this acm" : `HTTP ${res.status}`;
      console.error(`acm status: the editor on :${live.port} did not take it (${why})`);
      process.exit(1);
    }
    const { progress } = (await res.json()) as { progress: AgentProgress };
    console.log(state === "ready" ? "the page says it is their turn" : `the page says you are working${progress.note ? `: ${progress.note}` : ""}`);
    return;
  }

  // ── Guided review (#96) ─────────────────────────────────────────────────────
  // Changes nothing in the document: it only says in which order to take what is there.
  if (cmd === "guide") {
    const person = wakeSettings(await readConfig<Record<string, unknown>>("settings.json", {})).humanAuthor;
    const content = await readDocText(docPath);
    if (f.positional.length > 0 || f.clear) {
      let guide: Guide | null = null;
      try {
        if (f.positional.length % 2 || (f.clear && f.positional.length)) {
          throw new Error('usage: acm guide "<phrase>" "<what is wanted>" ["<phrase>" "<what is wanted>" …] | acm guide --clear');
        }
        const steps: GuideStep[] = [];
        for (let i = 0; i < f.positional.length; i += 2) {
          const step = guideStep(content, f.positional[i], f.positional[i + 1].replace(/\s+/g, " ").trim(), person);
          if (steps.some((s) => s.targets.some(({ id }) => step.targets.some((target) => target.id === id)))) {
            throw new Error(`"${f.positional[i].slice(0, 48)}" is in the guide twice${step.group ? ` (group ${step.group} is one step)` : ""}`);
          }
          steps.push(step);
        }
        if (steps.length) guide = { author, id: crypto.randomUUID(), steps };
      } catch (error) {
        console.error(`acm guide: ${(error as Error).message}`);
        process.exit(1);
      }
      await writeGuide(docPath, guide);
      await announceGuide(docPath);
      console.log(guide ? `guided review of ${steps(guide.steps.length)}: the page offers it, and they start it` : "no guided review any more");
      return;
    }
    const guide = await readGuide(docPath);
    if (!guide) {
      console.log("no guided review");
      return;
    }
    const stops = guideStops(guide, content, groupCards(scanTokens(content), content), person);
    for (const [i, { step, cards, state }] of stops.entries()) {
      const id = cards[0]?.comments[0]?.id;
      const what = step.group ? `group ${step.group}` : id ? `#${id}` : "";
      console.log(`${i + 1}. [${state === "answered" ? "answered: your turn" : state}] ${step.ask}${what ? `  (${what})` : ""}`);
    }
    const left = stops.filter((stop) => stop.state === "open").length;
    console.log(`\n${steps(stops.length)}, ${left} open`);
    return;
  }

  // ── Read-only verb ──────────────────────────────────────────────────────────
  if (cmd === "threads") {
    const content = await readDocText(docPath);
    if (f.resolved) {
      const history = await readDecisionHistory(docPath);
      const past = pastThreads(history.decisionEvents, content, f.positional);
      for (const issue of history.issues) console.error(`acm threads: warning: ${issue.message}`);
      if (f.json) return void console.log(JSON.stringify(past, null, 2));
      for (const thread of past) console.log(`${formatPastThread(thread)}\n`);
      const matching = f.positional.length > 0 ? ` matching ${JSON.stringify(f.positional.join(" "))}` : "";
      console.log(`${past.length} past thread${past.length === 1 ? "" : "s"}${matching}`);
      return;
    }
    // The human's persisted seen-set: the same ~/.config/acm/settings.json the GUI
    // hydrates from (GET /api/settings is a plain read of this file), so agents see
    // what the human has already read — no live server needed. Read-only here; only
    // the GUI marks seen.
    const cfg = await readConfig<Record<string, unknown>>("settings.json", {});
    const seenKeys = new Set(seenStateForDocument(cfg, docPath).keys);
    // A live editor holds the sent state: a thread the person is still writing (no
    // Send yet) is theirs, not the agent's turn. With no editor open, the file is
    // the whole truth and everything waiting is the agent's turn, as before.
    const summary = applySendState(
      threadsSummary(content, seenKeys, wakeSettings(cfg).humanAuthor),
      await sentThreadKeys(docPath),
    );
    const listed = f.yourTurn ? summary.filter((t) => t.awaitingAgent) : summary;
    if (f.json) {
      // contentKey repeats every comment in full: internal bookkeeping, left out.
      console.log(JSON.stringify(listed.map(({ contentKey: _, ...t }) => t), null, 2));
      return;
    }
    for (const t of listed) {
      const anchor = t.anchor ? `⟦${t.anchor.slice(0, 40)}⟧ ` : "";
      // A thread on an inline suggestion says so, and can be [seen] as well once the
      // person has commented there.
      const marks = `${t.applicable ? " [SUGGEST]" : ""}${t.onSuggestion ? " [suggestion]" : ""}${t.seen ? " [seen]" : ""}${t.editRequested ? " [edit requested]" : ""}${t.group ? ` [group ${t.group}]` : ""}${t.aboutGroup ? " [about the group]" : ""}${t.awaitingAgent ? " [your turn]" : ""}${t.awaitingSend ? " [not sent yet]" : ""}`;
      console.log(`#${t.id} (${t.count}) @${t.authors.join(" @")}${marks}  ${anchor}${t.preview}`);
    }
    // seen === null (a suggestion the person has not commented on) stays out of the
    // count, matching the GUI's inbox counter.
    const unseen = summary.filter((t) => t.seen === false).length;
    const yourTurn = summary.filter((t) => t.awaitingAgent).length;
    // Threads the person is still writing are counted apart, never as your turn:
    // leave them alone until they press Send.
    const notSent = summary.filter((t) => t.awaitingSend).length;
    const waiting = notSent > 0 ? `, ${notSent} not sent yet` : "";
    console.log(`\n${summary.length} threads, ${unseen} unseen, ${yourTurn} your turn${waiting}`);
    return;
  }

  if (cmd === "heal" && f.check) {
    // Every problem in the document, whoever wrote it: what a write reports, against nothing.
    const content = await readDocText(docPath);
    const problems = writeProblems("", content);
    if (f.json) {
      console.log(JSON.stringify(problems.map(({ key: _, ...p }) => p), null, 2));
    } else if (problems.length === 0) {
      console.log("acm heal: no markup problems");
    } else {
      for (const p of problems) console.log(problemLine(p));
      const left = writeProblems("", healDocument(content)).length;
      console.log(
        `\n${problems.length} markup problem${problems.length === 1 ? "" : "s"}, ` +
          `${left} after acm heal`,
      );
    }
    if (problems.length > 0) process.exit(1);
    return;
  }

  // ── Mutating verbs: snapshot → transform → write → verify ─────────────────────
  const before = await readDocText(docPath);
  let after: string;
  let note: string;
  let decisionEvents: DecisionEvent[] = [];
  try {
    if (cmd === "apply" || (cmd === "reply" && f.batch)) {
      // "apply" is a deprecated spelling: it is the GUI's SUGGEST-card action (CONTEXT.md).
      if (cmd === "apply") console.error("acm apply is deprecated — use `acm reply --batch <edits.json>`");
      const file = f.batch ?? f.positional[0];
      if (!file) throw new Error("usage: acm reply --batch <edits.json> [--doc <file>]");
      ({ after, note, decisionEvents } = await planRound(before, file, author));
    } else if (isReviewVerb(cmd)) {
      const [plan] = keepGroupTalk(before, [planVerb(before, cmd, f, author)]);
      if (plan.newGroup) throw new Error(noSuchGroup(plan.newGroup.id));
      after = applyRangedEdits(before, plan.edits);
      note = plan.note;
      decisionEvents = plan.events;
    } else switch (cmd) {
      case "heal": {
        // Mechanical repair of markup that renders raw: nested comments, comments
        // trapped in tracked changes, multi-block anchors. Snapshot-first (below).
        const beforeCount = validateMarkup(before).length;
        after = healDocument(before);
        const remaining = validateMarkup(after).length;
        note = `healed ${beforeCount - remaining} of ${beforeCount} markup issues (${remaining} remain)`;
        break;
      }
      case "wrap": {
        // Markup-safe prose reflow (vim textwidth analog). Constructs are atomic,
        // so token ids / seen-state survive; structure lines stay verbatim.
        const width = f.positional[0] ? Number(f.positional[0]) : 88;
        if (!Number.isFinite(width) || width < 20) throw new Error("usage: acm wrap [width≥20] [--doc]");
        // hardWrap works on LF lines; keep a CRLF document CRLF (#106). Only the line
        // breaks OUTSIDE markup are converted, so a comment body keeps its exact bytes
        // (and its token id / seen key) whatever endings it holds.
        // The convention is read from the prose only: a comment's own endings don't count.
        const crlf = proseOnly(before).includes("\r\n");
        const wrapped = hardWrap(crlf ? outsideMarkup(before, (t) => t.replaceAll("\r\n", "\n")) : before, width);
        after = crlf ? outsideMarkup(wrapped, (t) => t.replaceAll("\n", "\r\n")) : wrapped;
        note = `hard-wrapped prose to ${width} columns`;
        break;
      }
      default:
        throw new Error(`unknown verb: ${cmd}`);
    }
  } catch (err) {
    console.error(`acm ${cmd}: ${(err as AmbiguityError).message}`);
    process.exit(1);
  }

  await commitWrite(docPath, before, after, cmd, note, decisionEvents, author);
}

// ── The review verbs: what one command changes, planned against `before` ──────

const REVIEW_VERBS = ["reply", "comment", "suggest", "accept", "reject", "resolve"] as const;
type ReviewVerb = (typeof REVIEW_VERBS)[number];
const isReviewVerb = (cmd: string): cmd is ReviewVerb => (REVIEW_VERBS as readonly string[]).includes(cmd);

interface VerbPlan extends Plan {
  note: string;
  /** A reply to a group the document does not hold yet: another item of the batch makes it. */
  newGroup?: { id: string; marker: string };
}

function checkMode(cmd: string, f: Flags): void {
  if (f.mode && cmd !== "suggest") throw new UsageError(`acm ${cmd}: --${f.mode} goes with acm suggest only`);
}

function planVerb(before: string, cmd: ReviewVerb, f: Flags, author: string): VerbPlan {
  const [phrase, text] = f.positional;
  switch (cmd) {
    case "reply":
    case "comment": {
      if (cmd === "reply" || f.reply) {
        // Reply: thread onto the one existing comment whose body matches <phrase>.
        const usage = cmd === "reply" ? "acm reply" : "acm comment --reply";
        if (f.group) {
          // About the whole group (#97): its reason, or an answer to what was asked about it.
          if (!phrase || text) throw new Error(`usage: ${usage} --group <id> "<text>" [--doc] [--author]  (one reply for the whole group)`);
          const marker = groupReplyMarker(f.group, author, phrase);
          const edit = groupReplyEdit(before, f.group, marker);
          return {
            edits: edit ? [edit] : [],
            events: [],
            note: `replied to group "${f.group}" as @${author}`,
            newGroup: edit === undefined ? { id: f.group, marker } : undefined,
          };
        }
        if (!phrase || !text) throw new Error(`usage: ${usage} "<phrase>" "<text>" [--doc] [--author]`);
        const edit = replyEdit(before, phrase, author, text);
        return { edits: edit ? [edit] : [], events: [], note: `replied to "${phrase.slice(0, 40)}" as @${author}` };
      }
      // New comment: anchor on the unique prose <span> (#42).
      if (!phrase || !text)
        throw new Error('usage: acm comment "<span>" "<text>" [--group <id>] [--doc] [--author]  (reply: --reply/-r)');
      return {
        edits: [anchoredCommentEdit(before, phrase, author, text, f.group)],
        events: [],
        note: `comment${f.group ? ` [g:${f.group}]` : ""} anchored on "${phrase.slice(0, 40)}" as @${author}`,
      };
    }
    case "suggest":
      return { events: [], ...suggestVerb(before, f, author) };
    case "accept":
    case "reject": {
      if (f.group) {
        // Whole-group resolution (#21): every member edit lands in ONE write.
        const { edits, skipped } = groupDecisionEdits(before, f.group, cmd);
        const events = structuredSuggestionGroupDecisions(before, f.group, cmd, cmd, author, "cli");
        if (events.length !== edits.length) {
          throw new Error(`could not build audit events for every applied member of group "${f.group}"`);
        }
        const note = `${cmd}ed suggestion group "${f.group}" — ${edits.length} edits${skipped ? `, ${skipped} skipped` : ""}`;
        return { edits, events, note };
      }
      if (!phrase) throw new Error(`usage: acm ${cmd} "<phrase>" | acm ${cmd} --group <id>  [--doc]`);
      const pending = findPending(before, phrase);
      const edit = decisionEdit(before, phrase, cmd);
      const event =
        pending.type === "comment"
          ? structuredSuggestionDecision(before, pending, cmd, cmd, author, "cli")
          : inlineSuggestionDecision(pending, cmd, author, "cli");
      if (!event) throw new Error(`"${phrase.slice(0, 48)}" is not an anchored suggestion`);
      return { edits: [edit], events: [event], note: `${cmd}ed the suggestion matching "${phrase.slice(0, 40)}"` };
    }
    case "resolve": {
      if (!phrase) throw new Error('usage: acm resolve "<phrase>" [--doc]');
      return {
        edits: [resolveEdit(before, phrase)],
        events: [threadResolveDecision(before, findThread(before, phrase), author, "cli")],
        note: `resolved the thread matching "${phrase.slice(0, 40)}"`,
      };
    }
  }
}

const noSuchGroup = (group: string) => `no edit or note is in group "${group}"`;

/** Whether `edit` ends with a new edit or note of `group`, so that a reply can follow it. */
function startsGroup(edit: Plan["edits"][number], group: string): boolean {
  const last = liveComments(edit.insert).at(-1);
  return (
    last !== undefined && last.to === edit.insert.length && (suggestionGroupId(last.body) ?? noteGroupId(last.body)) === group
  );
}

/** One item of a batch: a review command as a list of its words, or the older
 *  `{ id, match, insert }`, a reply given as markup. */
function planItem(before: string, item: unknown, author: string): VerbPlan {
  if (Array.isArray(item)) {
    if (!item.every((word): word is string => typeof word === "string")) throw new Error("every word must be a string");
    const [cmd, ...words] = item;
    if (!cmd || !isReviewVerb(cmd)) throw new Error(`a batch takes ${REVIEW_VERBS.join(", ")}`);
    const f = parseFlags(words);
    checkMode(cmd, f);
    if (f.doc || f.batch || f.json || f.yourTurn || f.check || f.clear)
      throw new Error("an item takes the command's own words, --author and --group only");
    return planVerb(before, cmd, f, f.author ?? author);
  }
  const { match, insert } = (item ?? {}) as { match?: unknown; insert?: unknown };
  if (typeof match !== "string" || typeof insert !== "string")
    throw new Error('needs string "match" and "insert", or a command as a list: ["reply", "<phrase>", "<text>"]');
  const edit = appendEdit(before, match, canonicalizeCommentMarker(insert));
  return { edits: edit ? [edit] : [], events: [], note: "" };
}

/** Every change in the batch file as one edit. Throws, naming each item at fault, when
 *  any of them can't be made or would leave markup the editor flags: then none is.
 *  Checked on the document as read; what someone else changes before the write lands is
 *  merged and warned about after, as for every command. */
async function planRound(
  before: string,
  file: string,
  author: string,
): Promise<{ after: string; note: string; decisionEvents: DecisionEvent[] }> {
  const items: unknown = JSON.parse(await Bun.file(resolve(file)).text());
  if (!Array.isArray(items) || items.length === 0) throw new Error(`${file} must hold a list of changes`);
  const name = (index: number): string => {
    const item = items[index] as unknown;
    if (Array.isArray(item)) return `#${index + 1} ${item.slice(0, 2 + item.slice(1).findIndex((word) => !String(word).startsWith("--"))).join(" ").replace(/\s+/g, " ").slice(0, 60)}`;
    const id = (item as { id?: unknown } | null)?.id;
    return typeof id === "string" && id ? id : `#${index + 1}`;
  };
  const refuse = (errors: string[]): never => {
    throw new Error(`nothing written, ${errors.length} to fix:\n  ✗ ${errors.join("\n  ✗ ")}`);
  };

  const plans: VerbPlan[] = [];
  const errors: string[] = [];
  for (const [index, item] of items.entries()) {
    try {
      plans.push(planItem(before, item, author));
    } catch (err) {
      errors.push(`${name(index)}: ${(err as Error).message}`);
      plans.push({ edits: [], events: [], note: "" }); // so the others keep their places
    }
  }
  // The reason for a group this batch makes goes with the group's first edit.
  const joined = new Set<number>();
  const said = new Set<string>();
  for (const [index, { newGroup }] of plans.entries()) {
    if (!newGroup) continue;
    const host = plans.flatMap((plan) => plan.edits).find((edit) => startsGroup(edit, newGroup.id));
    if (!host) errors.push(`${name(index)}: ${noSuchGroup(newGroup.id)}`);
    else if (!said.has(`${newGroup.id} ${newGroup.marker}`)) {
      said.add(`${newGroup.id} ${newGroup.marker}`);
      host.insert += newGroup.marker;
      joined.add(index);
    }
  }
  const kept = keepGroupTalk(before, plans);
  const { content: after, events, conflicts, repeated, buried, buriesOld, formed } = combinePlans(before, kept);
  errors.push(...conflicts.map(([a, b]) => `${name(a)} and ${name(b)} change the same text, or text that touches`));
  errors.push(...buried.map((index) => `${name(index)}: another item opens a code block over it, so it would show as code`));
  if (formed) errors.push("together these items would turn plain text into a comment or a suggestion, or break one");
  if (buriesOld) errors.push("together these items put a comment or suggestion already in the document inside a code block");
  // Each direct change was checked alone; together they can still join two comments.
  if (!formed && !buriesOld) {
    const clashing = new Set(conflicts.flat());
    const direct = plans.flatMap((plan, index) => (plan.direct && !clashing.has(index) ? plan.edits : []));
    try {
      assertMarkupKept(before, direct.sort((a, b) => a.from - b.from));
    } catch (err) {
      errors.push(`the --direct items together: ${(err as Error).message}`);
    }
  }
  for (const [index, { edits }] of plans.entries()) {
    const own = writeProblems(before, applyRangedEdits(before, edits));
    errors.push(...own.map((problem) => `${name(index)}: ${problemLine(problem)}`));
  }
  // Items can also only break the markup together: then no one item is to blame.
  if (errors.length === 0) errors.push(...writeProblems(before, after).map(problemLine));
  if (errors.length > 0) refuse(errors);

  const skipped = kept.flatMap((plan, index) => ((plan.edits.length === 0 && !joined.has(index)) || repeated.includes(index) ? [name(index)] : []));
  let note = `applied ${items.length - skipped.length}/${items.length} in one write`;
  if (skipped.length > 0) note += `, skipped ${skipped.length} (idempotent): ${skipped.join(", ")}`;
  // What a single command would have warned about, under the item it belongs to.
  for (const [index, plan] of plans.entries()) {
    const [, ...more] = plan.note.split("\n");
    for (const line of more) note += `\n  ${name(index)}: ${line.trim()}`;
  }
  return { after, note, decisionEvents: events };
}

/** `acm suggest`: replace a span, or with a mode flag add text after one, reword a
 *  pending suggestion, or change agreed text at once. */
function suggestVerb(before: string, f: Flags, author: string): Omit<VerbPlan, "events"> {
  const [target, text] = f.positional;
  const usage = {
    after: '--after "<span>" "<text to add>" [--group <id>]',
    edit: '--edit "<phrase>" "<new wording>"',
    direct: '--direct "<span>" "<new text>"',
    replace: '"<span>" "<new wording>" [--group <id>]',
  }[f.mode ?? "replace"];
  if (!target || text === undefined || f.positional.length > 2)
    throw new Error(`usage: acm suggest ${usage} [--doc] [--author]`);
  if (f.group && (f.mode === "edit" || f.mode === "direct"))
    throw new Error(`--group goes on a new suggestion, not with --${f.mode}`);
  const about = `"${target.slice(0, 40)}"`;

  if (f.mode === "after") {
    const edit = additionEdit(before, target, author, text, f.group);
    const glued = gluedAdditionWarning(before, target, text, edit);
    return {
      edits: [edit],
      note: `suggested adding text after ${about}${f.group ? ` [g:${f.group}]` : ""}${glued ? `\n  ⚠ ${glued}` : ""}`,
    };
  }
  if (f.mode === "edit") {
    const { edits, lastWord } = rewordEdits(before, target, author, text);
    return {
      edits,
      note:
        `reworded the suggestion matching ${about}` +
        (lastWord ? `\n  @${lastWord} has the last word there: reply to say what changed` : ""),
    };
  }
  if (f.mode === "direct") {
    const edits = [directEdit(before, target, text)];
    return { edits, note: `changed ${about} in the text, with no suggestion`, direct: true };
  }
  const whitespace = suggestionWhitespaceWarning(target, text);
  return {
    edits: [suggestionEdit(before, target, author, text, f.group)],
    note:
      `SUGGEST${f.group ? `[g:${f.group}]` : ""} anchored on ${about} as @${author}` +
      (whitespace ? `\n  ⚠ ${whitespace}` : ""),
  };
}

/** `text` with every CriticMarkup construct removed: the prose between them. */
function proseOnly(text: string): string {
  let out = "";
  let at = 0;
  for (const t of scanTokens(text)) {
    if (t.from < at) continue;
    out += text.slice(at, t.from);
    at = t.to;
  }
  return out + text.slice(at);
}

/** `text` with `fn` applied to every stretch outside CriticMarkup constructs;
 *  the constructs themselves are copied byte for byte. */
function outsideMarkup(text: string, fn: (prose: string) => string): string {
  let out = "";
  let at = 0;
  for (const t of scanTokens(text)) {
    if (t.from < at) continue; // inside a construct already copied
    out += fn(text.slice(at, t.from)) + t.raw;
    at = t.to;
  }
  return out + fn(text.slice(at));
}

/** How long a write the caret blocks is tried again: longer than the editor guards a
 *  caret that has stopped moving (PRESENCE_TTL_MS in server.ts). */
const CARET_WAIT_MS = 6_000;

async function refusedByCaret(res: Response): Promise<boolean> {
  if (res.status !== 409) return false;
  const body = (await res.clone().json().catch(() => null)) as { conflict?: unknown } | null;
  return body?.conflict === "cursor";
}

/** Snapshot → write (through a live editor's 3-way merge if one's open, else direct)
 *  → re-parse + report. The single write authority for every mutating verb (#38), so
 *  the generic verbs and `spell replace` share one battle-tested path. No-op (with a
 *  note) when `after === before`. Exits the process on a real conflict / stale editor. */
async function commitWrite(
  docPath: string,
  before: string,
  after: string,
  cmd: string,
  note: string,
  decisionEvents: DecisionEvent[] = [],
  author = "Agent",
  source: "agent" | "restore" = "agent",
): Promise<void> {
  if (after === before) {
    console.log(`acm ${cmd}: no change. ${note}`);
    return;
  }
  const snap = await snapshot(docPath, cmd); // back up the PRE-edit doc

  // If the doc is open in a live editor, route the write THROUGH the server so this
  // edit and the human's concurrent typing 3-way merge instead of clobbering (#38).
  // No live editor → write the file directly (single writer, no race).
  const live = await liveServerFor(docPath);
  if (live?.proxied) {
    console.error(servedDocumentMessage(`acm ${cmd}`, docPath, live.port));
    if (snap) console.error(`  (pre-edit backup → ${snap})`);
    process.exit(1);
  }
  let final = after;
  let viaEditorPort: number | null = null;
  const commitDirect = async () => {
    const result = await writeDirectWithAudit(
      docPath,
      before,
      after,
      decisionEvents,
      undefined,
      { author, operation: cmd, source },
    );
    if (result.status === "written") {
      final = result.content;
      return;
    }
    if (result.status === "conflict") {
      console.error(
        `acm ${cmd}: NOT applied — the document changed under this direct edit. Retry in a moment.`,
      );
      if (snap) console.error(`  (nothing written; pre-edit backup → ${snap})`);
      process.exit(1);
    }
    console.error(
      `acm ${cmd}: the document changed, but its decision history could not be persisted: ` +
        result.message,
    );
    for (const line of directAuditFailureGuidance(result)) console.error(line);
    if (snap) console.error(`  pre-edit backup → ${snap}`);
    process.exit(1);
  };
  // The editor may still apply a write whose response never arrived, so the outcome
  // is UNKNOWN (#101): a blind retry of `suggest`/`accept` would fail on its own result.
  const reportUnknownOutcome = (reason: string): never => {
    console.error(
      `acm ${cmd}: the ACM editor on :${live?.port} did not respond to the write ` +
        `(${reason}) — NOT falling back to a direct write, which could clobber unsaved ` +
        `edits in it. Outcome unknown: the editor may still have applied it. Check with ` +
        `\`acm threads\` (or re-read the doc) before retrying. If that editor is actually ` +
        `gone, remove its :${live?.port} entry from ~/.config/acm/instances.json.`,
    );
    if (snap) console.error(`  (pre-edit backup → ${snap})`);
    process.exit(1);
  };
  if (live) {
    if (
      decisionEvents.length > 0 &&
      !(await persistDecisionEventsViaServer(live.port, live.doc, []))
    ) {
      console.error(
        `acm ${cmd}: the ACM editor on :${live.port} does not support durable decision history. ` +
          `Rebuild/restart it before applying this review decision. Nothing written.`,
      );
      if (snap) console.error(`  (pre-edit backup → ${snap})`);
      process.exit(1);
    }
    let res: Response | null = null;
    let refused = false;
    let failure: unknown;
    const send = () =>
      fetch(`http://127.0.0.1:${live.port}/api/agent-write`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          base: before,
          content: after,
          documentPath: live.doc,
          author,
          operation: cmd,
          source,
          decisionEvents,
        }),
        // Env override exists for the test suite (a black-holed-port test shouldn't
        // cost 10 real seconds); users never set it.
        signal: AbortSignal.timeout(Number(process.env.ACM_AGENT_WRITE_TIMEOUT_MS) || 10_000),
      });
    try {
      res = await send();
      // Right after Send the person's caret is often still in the text they commented
      // on. Nothing was written, so ask again until they have been still long enough for
      // the editor to stop guarding it, rather than leave every agent to do so (#82).
      const giveUp = Date.now() + CARET_WAIT_MS;
      while (Date.now() < giveUp && (await refusedByCaret(res))) {
        await Bun.sleep(500);
        res = null; // the refusal says nothing about how this next attempt ends
        res = await send();
      }
    } catch (err) {
      refused = isConnectionRefused(err);
      failure = err;
    }

    if (!res && refused) {
      // Connection REFUSED: the editor died between the liveness probe and this POST.
      // With no live server there's no second writer to race, so a direct write is
      // safe (the pre-edit snapshot above is the recovery net).
      await commitDirect();
    } else if (!res) {
      // Timed out / indeterminate — the editor may be ALIVE but slow or blocked, and
      // may hold unsaved human edits. Never direct-write over a possibly-live editor:
      // fail loudly instead (the same never-fake-success stance as the skew case below).
      reportUnknownOutcome((failure as Error)?.message ?? "no response");
    } else {
      // Read the body as text first: a transport failure or timeout while reading it
      // is the same unknown outcome (the write may have committed, #101), while a body
      // that isn't JSON is the older-build case handled below.
      let raw = "";
      try {
        raw = await res.text();
      } catch (err) {
        return reportUnknownOutcome((err as Error)?.message ?? "response interrupted");
      }
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // not an agent-write response: handled by the version-skew branch below
      }
      const body = parsed as
        | {
            version?: number;
            content?: string;
            conflict?: string;
            audit?: {
              status?: string;
              code?: string;
              retryable?: boolean;
              decisionEvents?: DecisionEvent[];
              decisionEventIds?: string[];
            };
          }
        | null;
      let auditRecovered = false;
      if (res.status === 409 && body) {
        // A real conflict from THIS ACM (cursor guard or same-span overlap): not applied.
        const why =
          body.conflict === "cursor"
            ? "the human's cursor is in that span in the open editor"
            : "the document changed under this edit in the open editor";
        console.error(`acm ${cmd}: NOT applied — ${why}. Retry in a moment.`);
        if (snap) console.error(`  (nothing written; pre-edit backup → ${snap})`);
        process.exit(1);
      }
      if (!res.ok || !body || typeof body.version !== "number") {
        if (
          body?.audit?.status === "failed" &&
          body.audit.code === "decision-persistence" &&
          typeof body.content === "string"
        ) {
          if (await persistDecisionEventsViaServer(live.port, live.doc, decisionEvents)) {
            final = body.content;
            viaEditorPort = live.port;
            auditRecovered = true;
          } else {
            const restored = await rollBackUnauditedLiveWrite(
              live.port,
              live.doc,
              before,
              after,
              body.content,
            );
            console.error(
              `acm ${cmd}: the document changed, but its decision history could not be persisted.`,
            );
            console.error(
              restored
                ? "  document was restored; no review decision was applied"
                : "  CRITICAL: document rollback also failed; restore the pre-edit backup before continuing",
            );
            if (snap) console.error(`  pre-edit backup → ${snap}`);
            process.exit(1);
          }
        } else {
          // The server answered, but NOT with the agent-write protocol — almost certainly
          // an OLDER ACM on this port whose SPA fallback served HTML (or a 5xx). Do NOT
          // fall back to a direct write: that editor is ALIVE and may hold unsaved human
          // edits a blind write would clobber. Fail loudly so it gets rebuilt + retried.
          console.error(
            `acm ${cmd}: the ACM editor on :${live.port} did not accept the write ` +
              `(HTTP ${res.status}; not an agent-write response) — it's likely running an ` +
              `older build. Rebuild/restart it (\`just install\`) and retry. Nothing written.`,
          );
          if (snap) console.error(`  (pre-edit backup → ${snap})`);
          process.exit(1);
        }
      }
      if (
        decisionEvents.length > 0 &&
        !auditRecovered &&
        !decisionEventsAcknowledged(decisionEvents, body.audit)
      ) {
        if (!(await persistDecisionEventsViaServer(live.port, live.doc, decisionEvents))) {
          const restored =
            typeof body.content === "string" &&
            (await rollBackUnauditedLiveWrite(live.port, live.doc, before, after, body.content));
          console.error(
            `acm ${cmd}: the editor changed the document but did not persist decision history.`,
          );
          console.error(
            restored
              ? "  document was restored; no review decision was applied"
              : "  CRITICAL: document rollback also failed; restore the pre-edit backup before continuing",
          );
          if (snap) console.error(`  pre-edit backup → ${snap}`);
          process.exit(1);
        }
      }
      if (body.content !== undefined) final = body.content; // the merged bytes now on disk
      viaEditorPort = live.port;
    }
  } else {
    await commitDirect();
  }

  const toks = scanTokens(final);
  const comments = toks.filter((t) => t.type === "comment").length;
  console.log(`acm ${cmd}: ${note}`);
  if (snap) console.log(`  backup → ${snap}`);
  if (viaEditorPort !== null)
    console.log(`  written via the live editor on :${viaEditorPort} (merged with any concurrent human edits)`);
  const problems = problemsThisWriteAdded(before, after, final);
  reportWriteProblems(cmd, problems);
  console.log(
    `  comments: ${comments} | applicable SUGGEST cards: ${applicableSuggestionIds(final, toks).size}` +
      problemTally(problems),
  );
}

/** What this write added (#27), judged in the bytes now on disk. When the live
 *  editor merged in the person's concurrent edits, those can decide whether a
 *  comment applies (a highlight added or removed meanwhile), so problems are judged
 *  in the merged copy and kept when they belong to the write: a comment it added,
 *  or a problem its own result had. A person's edit is never blamed on the agent,
 *  except where a comment repeats the agent's exact bytes elsewhere. */
function problemsThisWriteAdded(before: string, after: string, final: string): WriteProblem[] {
  const own = writeProblems(before, after);
  if (final === after) return own;
  const ours = new Set([...addedCommentRaws(before, after), ...own.map((p) => p.key)]);
  return writeProblems(before, final).filter((p) => ours.has(p.key));
}

/** Warn on stderr, naming each problem's line, thread and reason. The write has
 *  already landed, so this never exits non-zero: a failing exit would invite a
 *  retry that writes the comment twice. */
function reportWriteProblems(cmd: string, problems: WriteProblem[]): void {
  if (problems.length === 0) return;
  const n = problems.length;
  console.error(
    `acm ${cmd}: warning: this write added ${n} problem${n === 1 ? "" : "s"} the editor will flag. ` +
      `It is written; fix ${n === 1 ? "it" : "them"} before the person reviews ${n === 1 ? "it" : "them"}:`,
  );
  for (const p of problems) console.error(`  ${problemLine(p)}`);
}

/** One problem as a line: where it is, whose text it is in, and why. */
function problemLine(p: WriteProblem): string {
  let where = `line ${p.line}`;
  if (p.threadId !== null) {
    where += `, thread #${p.threadId}${p.anchor !== null ? ` on ⟦${p.anchor}⟧` : " (point comment, no span)"}`;
    if (p.commentId !== p.threadId) where += `, comment #${p.commentId}`;
  }
  return `${where} "${p.preview}": ${p.reason}`;
}

/** The summary line's count of what this write added that won't work. */
function problemTally(problems: WriteProblem[]): string {
  const suggest = problems.filter((p) => p.suggestion).length;
  const other = problems.length - suggest;
  let out = "";
  if (suggest > 0) out += ` | ⚠ ${suggest} new SUGGEST won't apply`;
  if (other > 0) out += ` | ⚠ ${other} new markup problem${other === 1 ? "" : "s"}`;
  return out;
}

// ── acm spell [list|add|ignore|replace] — review & fix spelling from the shell ─
// The browser checker (editor/spellcheck.ts) only runs inside the editor; this is
// the same engine over a raw .md (cli/spellEngine.ts), reading the SAME persisted
// variant (UK/US) and personal dictionary the GUI uses. Four sub-verbs:
//   list (default) — every flagged word, counts, suggestions (--json for agents)
//   add <word…>    — keep words: append to the personal dictionary (shared with GUI)
//   ignore <word…> — stop flagging words in THIS doc only (settings.json spellIgnore
//                    keyed by absolute doc path; the GUI seeds its session ignore set
//                    from it, so squiggles agree). For foreign words/names that are
//                    valid here but don't belong in the global dictionary.
//   replace <w> <r>— fix every flagged occurrence of <w> in the doc, case-preserving
//   suggest [word…] — one anchored SUGGEST[g:spelling] card per flagged occurrence
//                    (top suggestion as the replacement), never auto-applied; the
//                    human Applies/Rejects each, or the whole group at once (#29)

/** The persisted spelling variant + personal dictionary + per-doc ignore lists
 *  (~/.config/acm/settings.json), with fresh-install defaults (British, empty). */
async function spellConfig(): Promise<{
  variant: SpellVariant;
  dictionary: string[];
  spellIgnore: Record<string, string[]>;
}> {
  const cfg = await readConfig<{
    settings?: { spellVariant?: SpellVariant };
    dictionary?: unknown;
    spellIgnore?: unknown;
  }>("settings.json", {});
  const ig = cfg.spellIgnore;
  return {
    variant: cfg.settings?.spellVariant === "us" ? "us" : "uk",
    dictionary: Array.isArray(cfg.dictionary) ? (cfg.dictionary as string[]) : [],
    spellIgnore:
      ig && typeof ig === "object" && !Array.isArray(ig) ? (ig as Record<string, string[]>) : {},
  };
}

/** Any live ACM server (settings are global, not per-doc, so any owner will do).
 *  Callers writing settings fall back to a direct writeConfig when this is null,
 *  so an UNREACHABLE editor (probe timed out — possibly alive but slow) must not
 *  collapse to "none": that direct write would race the running server's own
 *  settings writes. Fail loudly instead, same stance as commitWrite. */
async function anyLiveServer(): Promise<{ port: number } | null> {
  // Scan ALL instances before deciding: settings are global, so ANY unreachable
  // editor makes the write unsafe — routing through a different live one doesn't
  // help, and the answer must not depend on registry (port) order.
  // A proxied `acm serve` keeps its people's settings in its own files and answers
  // only proxy-verified requests: never route this machine's settings through it.
  const registered = (await liveInstances()).filter((entry) => !entry.proxied);
  const states = await Promise.all(registered.map(probeInstanceState));
  const wedged = registered.find((_, i) => states[i] === "unreachable");
  if (wedged) {
    console.error(
      `acm: the ACM editor on :${wedged.port} did not answer its port (busy machine?) — ` +
        `not writing settings behind its back. Nothing written. Retry in a moment; if that ` +
        `editor is actually gone, remove its :${wedged.port} entry from ~/.config/acm/instances.json.`,
    );
    process.exit(1);
  }
  const live = registered.find((_, i) => states[i] === "live");
  return live ? { port: live.port } : null;
}

/** 1-based line number of `offset` in `text` (for the list view). */
function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

async function runSpell(f: Flags, author: string): Promise<void> {
  const sub = f.positional[0] ?? "list";
  if (sub === "add") return runSpellAdd(f);
  if (sub !== "list" && sub !== "ignore" && sub !== "replace" && sub !== "suggest") {
    console.error(`acm spell: unknown subcommand "${sub}" — use: list | add | ignore | replace | suggest`);
    process.exit(1);
  }

  const docPath = await docPathFrom(f);
  if (sub === "ignore") return runSpellIgnore(f, docPath);
  const { variant, dictionary, spellIgnore } = await spellConfig();
  const ignored = spellIgnore[docPath] ?? [];
  const engine = loadSpellEngine(variant, dictionary, ignored);
  const before = await readDocText(docPath);

  if (sub === "list") {
    printFlagged(engine, before, f.json);
    if (!f.json && ignored.length)
      console.log(`  (${ignored.length} word${ignored.length === 1 ? "" : "s"} ignored for this doc — acm spell ignore)`);
    return;
  }

  if (sub === "suggest") return runSpellSuggest(f, engine, docPath, before, author);

  // replace <word> <replacement>
  const word = f.positional[1];
  const replacement = f.positional[2];
  if (!word || replacement === undefined) {
    console.error('usage: acm spell replace "<word>" "<replacement>" [--doc <file>]');
    process.exit(1);
  }
  const after = engine.applyReplaceAll(before, word.toLowerCase(), replacement);
  if (after === before) {
    console.log(`acm spell replace: no flagged "${word}" in the document — nothing to replace`);
    return;
  }
  await commitWrite(
    docPath,
    before,
    after,
    "spell replace",
    `replaced every flagged "${word}" → "${replacement}"`,
    [],
    author,
  );
}

/** `acm spell suggest [word…]` — one anchored SUGGEST card per flagged occurrence
 *  (all flagged words, or only the given ones), the top suggestion as the
 *  replacement, all in one group (`--group`, default "spelling") so the human can
 *  Apply all. Proposals only — nothing is corrected until the human applies. Words
 *  inside existing anchors/markup (including cards from an earlier run) are skipped,
 *  so a re-run adds only what's new. Writes through commitWrite like every verb. */
async function runSpellSuggest(
  f: Flags,
  engine: SpellEngine,
  docPath: string,
  before: string,
  author: string,
): Promise<void> {
  const group = f.group ?? "spelling";
  if (!/^[^\]\s]+$/.test(group)) {
    console.error(`acm spell suggest: invalid group id "${group}" (no spaces or "]")`);
    process.exit(1);
  }
  const only = new Set(f.positional.slice(1).map((w) => w.trim().toLowerCase()).filter(Boolean));
  const top = new Map<string, string | undefined>();
  const noSuggestion = new Set<string>();
  const spans: SuggestionAt[] = [];
  for (const o of engine.occurrences(before)) {
    const lower = o.word.toLowerCase();
    if (only.size > 0 && !only.has(lower)) continue;
    if (!top.has(o.word)) top.set(o.word, engine.suggest(o.word)[0]);
    const best = top.get(o.word);
    if (!best) {
      noSuggestion.add(o.word);
      continue;
    }
    spans.push({ from: o.from, to: o.to, replacement: matchCase(o.word, best) });
  }
  const { content: after, skipped } = addSuggestionsAt(before, spans, author, group);
  const added = spans.length - skipped.length;
  let note = `${added} SUGGEST[g:${group}] card${added === 1 ? "" : "s"} for flagged words as @${author}` +
    ` — review them in the editor (Apply all applies the group)`;
  if (skipped.length)
    note += `\n  skipped ${skipped.length} inside existing markup: ` +
      [...new Set(skipped.map((s) => before.slice(s.from, s.to)))].join(", ");
  if (noSuggestion.size) note += `\n  no suggestion for: ${[...noSuggestion].join(", ")}`;
  if (only.size > 0 && spans.length === 0 && noSuggestion.size === 0)
    note += `\n  none of ${[...only].join(", ")} is flagged in the document`;
  await commitWrite(docPath, before, after, "spell suggest", note, [], author);
}

/** `acm spell add <word…>` — append to the personal dictionary. Routed through a live
 *  editor's /api/settings (server merges under withLock) when one's open, else written
 *  to the config file directly. Shared with the GUI's "Add to dictionary". */
async function runSpellAdd(f: Flags): Promise<void> {
  const words = f.positional.slice(1).map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) {
    console.error("usage: acm spell add <word> [word…]   (keeps words in your personal dictionary)");
    process.exit(1);
  }
  const live = await anyLiveServer();
  let merged: string[] = [];
  let added: string[] = [];
  if (live) {
    const cfg = await readConfig<Record<string, unknown>>("settings.json", {});
    const current = Array.isArray(cfg.dictionary) ? (cfg.dictionary as string[]) : [];
    merged = [...new Set([...current, ...words])].sort();
    added = merged.filter((word) => !current.includes(word));
    const res = await fetch(`http://127.0.0.1:${live.port}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dictionary: merged }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!res || !res.ok) {
      console.error(`acm spell add: the ACM editor on :${live.port} did not accept the update — nothing written.`);
      process.exit(1);
    }
  } else {
    await updateConfig<Record<string, unknown>>("settings.json", {}, (cfg) => {
      const current = Array.isArray(cfg.dictionary) ? (cfg.dictionary as string[]) : [];
      merged = [...new Set([...current, ...words])].sort();
      added = merged.filter((word) => !current.includes(word));
      return { ...cfg, dictionary: merged };
    });
  }

  if (added.length === 0) {
    console.log(`acm spell add: nothing new — already in your dictionary (${merged.length} words)`);
    return;
  }
  console.log(`acm spell add: +${added.length} → ${added.join(", ")}`);
  console.log(`  personal dictionary now ${merged.length} words (~/.config/acm/settings.json)`);
  if (live) console.log(`  click back into the open editor to clear their squiggles (it re-reads on focus)`);
}

/** `acm spell ignore <word…>` — stop flagging words in THIS doc only. Stored in
 *  settings.json under spellIgnore[<abs doc path>]; the GUI seeds its session ignore
 *  set from the same list, so the CLI and the squiggles agree. Unlike `add`, the
 *  words are never taught to the speller and never leave this document. */
async function runSpellIgnore(f: Flags, docPath: string): Promise<void> {
  const words = f.positional.slice(1).map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) {
    console.error("usage: acm spell ignore <word> [word…]   (stops flagging them in THIS doc only)");
    process.exit(1);
  }
  const live = await anyLiveServer();
  let merged: string[] = [];
  let added: string[] = [];
  if (live) {
    const cfg = await readConfig<Record<string, unknown>>("settings.json", {});
    const rawMap = cfg.spellIgnore;
    const map: Record<string, string[]> =
      rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
        ? { ...(rawMap as Record<string, string[]>) }
        : {};
    const current = Array.isArray(map[docPath]) ? map[docPath] : [];
    merged = [...new Set([...current, ...words])].sort();
    added = merged.filter((word) => !current.includes(word));
    map[docPath] = merged;
    const res = await fetch(`http://127.0.0.1:${live.port}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spellIgnore: map }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!res || !res.ok) {
      console.error(`acm spell ignore: the ACM editor on :${live.port} did not accept the update — nothing written.`);
      process.exit(1);
    }
  } else {
    await updateConfig<Record<string, unknown>>("settings.json", {}, (cfg) => {
      const rawMap = cfg.spellIgnore;
      const map: Record<string, string[]> =
        rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
          ? { ...(rawMap as Record<string, string[]>) }
          : {};
      const current = Array.isArray(map[docPath]) ? map[docPath] : [];
      merged = [...new Set([...current, ...words])].sort();
      added = merged.filter((word) => !current.includes(word));
      map[docPath] = merged;
      return { ...cfg, spellIgnore: map };
    });
  }

  if (added.length === 0) {
    console.log(`acm spell ignore: nothing new — already ignored for this doc (${merged.length} words)`);
    return;
  }
  console.log(`acm spell ignore: +${added.length} → ${added.join(", ")}`);
  console.log(`  ${merged.length} word${merged.length === 1 ? "" : "s"} ignored for ${docPath}`);
  if (live) console.log(`  click back into the open editor to clear their squiggles (it re-reads on focus)`);
}

/** Print the flagged words (one row each) or a JSON array for agent consumption. */
function printFlagged(engine: SpellEngine, text: string, json: boolean): void {
  const rows = engine.flagged(text).map((w) => ({
    word: w.word,
    lower: w.lower,
    count: w.count,
    line: lineOf(text, w.from),
    suggestions: engine.suggest(w.word),
  }));
  if (json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log("acm spell: no misspellings — all clear ✓");
    return;
  }
  for (const r of rows) {
    const count = r.count > 1 ? ` ×${r.count}` : "";
    const sugg = r.suggestions.length ? `  →  ${r.suggestions.join(", ")}` : "  (no suggestions)";
    console.log(`  ${r.word}${count}${sugg}   ·  L${r.line}`);
  }
  console.log(
    `\n${rows.length} word${rows.length === 1 ? "" : "s"} flagged` +
      `\n  propose fixes as SUGGEST cards: acm spell suggest [word…]` +
      `\n  fix:  acm spell replace "<word>" "<correction>"` +
      `\n  keep: acm spell add "<word>" [word…]`,
  );
}

// ── acm import <Google Docs URL|file.docx> [out.md] → CriticMarkup ────────────
async function runImport(f: Flags): Promise<void> {
  const [src, outArg] = f.positional;
  if (!src) {
    console.error("usage: acm import <Google Docs URL|file.docx> [out.md]");
    process.exit(1);
  }
  let imported: Awaited<ReturnType<typeof importDocument>>;
  try {
    imported = await importDocument(src, outArg, fetch, async (outputPath) => {
      const served = await servedOwnerOf(outputPath);
      if (served) throw new Error(servedDocumentMessage("refused", outputPath, served.port).replace(/^refused: /, ""));
    });
  } catch (error) {
    console.error(`acm import: ${(error as Error).message}`);
    process.exit(1);
  }
  const diags = validateMarkup(imported.markdown);
  console.log(`acm import: ${imported.outputPath}`);
  console.log(
    `  comments: ${imported.comments} (${imported.highlights} anchored, ${imported.comments - imported.highlights} point)`,
  );
  console.log(
    `  markup diagnostics: ${diags.length === 0 ? "0 (clean)" : `${diags.length} — open in ACM and click Review`}`,
  );
}
