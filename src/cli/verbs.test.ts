// CLI verb dispatch — the reply/apply spellings (the pure edit semantics live in
// lib/agentEdits.test.ts; these pin the dispatch layer: bare reply vs --batch vs
// the deprecated `apply` alias). Spawned as real CLI runs because usage errors
// process.exit; every doc is a temp file passed via --doc, so no editor probing.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { strToU8, zipSync } from "fflate";
import {
  directAuditFailureGuidance,
  isAgentVerb,
  rollBackUnauditedLiveWrite,
  writeDirectWithAudit,
} from "./verbs";
import {
  appendDecisionEvent,
  appendDecisionEvents,
  decisionLogPath,
  listDecisionEvents,
} from "../server/decisions";
import { readDecisionRecoveryEvents } from "../server/decisionRecovery";
import { readDocumentProvenanceRange } from "../server/provenance";
import type { DecisionEvent } from "../lib/decision";
import { commentKey, groupCards, groupThreads, scanTokens } from "../lib/criticmarkup";
import { withCardSeen } from "../lib/seenState";
import type { CommentToken } from "../lib/types";

const CLI = resolve(import.meta.dir, "../../cli.ts");
const DOC = 'Prose under review.{>>@luis: is this clear?<<}\n';
const EDITS = [{ id: "t1", match: "is this clear?", insert: "{>>@claude: yes<<}" }];
const DECISION: DecisionEvent = {
  id: "decision-cli-001",
  timestamp: "2026-08-04T12:00:00.000Z",
  action: "resolve",
  actor: "Luis",
  source: "cli",
  target: { kind: "thread", id: "thread-1", threadId: "thread-1" },
  anchor: "Prose under review.",
  originalText: "Prose under review.{>>@luis: is this clear?<<}",
  proposedText: null,
  resultingText: "Prose under review.",
};
const SECOND_DECISION: DecisionEvent = {
  ...DECISION,
  id: "decision-cli-002",
  target: { kind: "thread", id: "thread-2", threadId: "thread-2" },
};

let dir: string;
let doc: string;
let edits: string;
const previousXdg = process.env.XDG_CONFIG_HOME;

function run(...args: string[]) {
  const env = { ...process.env };
  delete env.ACM_AUTHOR; // tests assert the default @claude author
  env.XDG_CONFIG_HOME = join(dir, "config");
  // timeout bounds a dispatch regression: if a verb ever falls out of VERBS,
  // cli.ts treats it as a filename and starts a long-lived server — spawnSync
  // would block forever and wedge the suite instead of failing. Fail fast.
  const p = Bun.spawnSync(["bun", CLI, ...args, "--doc", doc], { cwd: resolve(import.meta.dir, "../.."), env, timeout: 15_000 });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "acm-verbs-"));
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  doc = join(dir, "doc.md");
  edits = join(dir, "edits.json");
  writeFileSync(doc, DOC);
  writeFileSync(edits, JSON.stringify(EDITS));
});
afterEach(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  rmSync(dir, { recursive: true, force: true });
});

test("decisions stays on the agent-verb path", () => {
  expect(isAgentVerb("decisions")).toBe(true);
});

test("a compensating live rollback stays bound to the original document", async () => {
  let received: unknown = null;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      received = await request.json();
      return Response.json({ version: 2, content: "before\n" });
    },
  });

  const restored = await rollBackUnauditedLiveWrite(
    server.port!,
    "/docs/original.md",
    "before\n",
    "after\n",
    "after\n",
  );
  server.stop();

  expect(restored).toBe(true);
  expect(received).toEqual({
    base: "after\n",
    content: "before\n",
    documentPath: "/docs/original.md",
    author: "acm-cli",
    operation: "audit rollback",
    decisionEvents: [],
  });
});

test("a compensating rollback preserves a disjoint concurrent human edit", async () => {
  let received: unknown = null;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      received = await request.json();
      return Response.json({ version: 3, content: "old wording\nstable\nhuman after\n" });
    },
  });

  const restored = await rollBackUnauditedLiveWrite(
    server.port!,
    "/docs/original.md",
    "old wording\nstable\nhuman before\n",
    "new wording\nstable\nhuman before\n",
    "new wording\nstable\nhuman after\n",
  );
  server.stop();

  expect(restored).toBe(true);
  expect(received).toEqual({
    base: "new wording\nstable\nhuman after\n",
    content: "old wording\nstable\nhuman after\n",
    documentPath: "/docs/original.md",
    author: "acm-cli",
    operation: "audit rollback",
    decisionEvents: [],
  });
});

test("a compensating direct transaction preserves a disjoint concurrent file edit", async () => {
  const before = "old wording\nstable\nhuman before\n";
  const proposed = "new wording\nstable\nhuman before\n";
  writeFileSync(doc, before);

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [DECISION],
    async () => {
      writeFileSync(doc, "new wording\nstable\nhuman after\n");
      throw new Error("audit blocked");
    },
  );

  expect(result).toEqual({
    status: "audit-failed",
    restored: true,
    message: "audit blocked",
  });
  expect(readFileSync(doc, "utf8")).toBe("old wording\nstable\nhuman after\n");
});

test("a direct CLI merge rebases accepted-suggestion audit and provenance ranges", async () => {
  const before = "Header\n{~~old~>new~~}\nnew\n";
  const proposed = "Header\nnew\nnew\n";
  const current = "Agent note\n" + before;
  const final = "Agent note\n" + proposed;
  writeFileSync(doc, current);
  const beforeFrom = before.indexOf("{~~");
  const afterFrom = proposed.indexOf("new");
  const decision: DecisionEvent = {
    id: "direct-merged-suggestion",
    timestamp: "2026-08-14T10:30:00.000Z",
    action: "accept",
    actor: "Luis",
    source: "cli",
    target: {
      kind: "suggestion",
      id: "suggestion-direct-merge",
      beforeFrom,
      beforeTo: beforeFrom + "{~~old~>new~~}".length,
      afterFrom,
      afterTo: afterFrom + 3,
    },
    anchor: "old",
    originalText: "old",
    proposedText: "new",
    resultingText: "new",
    proposer: "Claude",
  };

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [decision],
    appendDecisionEvents,
    { author: "Codex", operation: "accept suggestion" },
  );

  expect(result).toEqual({ status: "written", content: final });
  expect(readFileSync(doc, "utf8")).toBe(final);
  const finalFrom = final.indexOf("new");
  expect((await listDecisionEvents(doc))[0].target).toMatchObject({
    afterFrom: finalFrom,
    afterTo: finalFrom + 3,
  });
  expect(await readDocumentProvenanceRange(doc, final, finalFrom, finalFrom + 3)).toMatchObject({
    segments: [{
      from: finalFrom,
      to: finalFrom + 3,
      author: "Claude",
      source: "suggestion",
      reviewedBy: "Luis",
      decisionId: decision.id,
    }],
  });
});

test("a compensating direct transaction refuses an overlapping concurrent file edit", async () => {
  const before = "old wording\nstable\n";
  const proposed = "new wording\nstable\n";
  const concurrent = "new wording revised again\nstable\n";
  writeFileSync(doc, before);

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [DECISION],
    async () => {
      writeFileSync(doc, concurrent);
      throw new Error("audit blocked");
    },
  );

  expect(result).toEqual({
    status: "audit-failed",
    restored: false,
    message: "audit blocked",
  });
  expect(readFileSync(doc, "utf8")).toBe(concurrent);
});

test("an uncertain direct audit error does not roll back an event already persisted", async () => {
  const before = "old wording\n";
  const proposed = "new wording\n";
  writeFileSync(doc, before);

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [DECISION],
    async (path, events) => {
      await appendDecisionEvents(path, events);
      throw new Error("lock cleanup failed after append");
    },
  );

  expect(result).toEqual({ status: "written", content: proposed });
  expect(readFileSync(doc, "utf8")).toBe(proposed);
  expect(await listDecisionEvents(doc)).toEqual([DECISION]);
});

test("a partial direct audit is retried without reverting its document edit", async () => {
  const before = "old wording\n";
  const proposed = "new wording\n";
  writeFileSync(doc, before);
  let attempts = 0;

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [DECISION, SECOND_DECISION],
    async (path, events) => {
      attempts += 1;
      if (attempts === 1) {
        await appendDecisionEvent(path, events[0]);
        throw new Error("audit interrupted after one event");
      }
      return appendDecisionEvents(path, events);
    },
  );

  expect(result).toEqual({ status: "written", content: proposed });
  expect(attempts).toBe(2);
  expect(readFileSync(doc, "utf8")).toBe(proposed);
  expect(await listDecisionEvents(doc)).toEqual([DECISION, SECOND_DECISION]);
});

test("a repeatedly failing partial audit keeps the applied prose instead of creating a ghost event", async () => {
  const before = "old wording\n";
  const proposed = "new wording\n";
  writeFileSync(doc, before);
  let attempts = 0;

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [DECISION, SECOND_DECISION],
    async (path, events) => {
      attempts += 1;
      if (attempts === 1) await appendDecisionEvent(path, events[0]);
      throw new Error("audit remains unavailable");
    },
  );

  expect(result).toEqual({
    status: "audit-failed",
    restored: false,
    message: "audit remains unavailable",
    retainedForAuditConsistency: true,
    auditRecovery: {
      status: "stored",
      decisionEventIds: [SECOND_DECISION.id],
    },
  });
  expect(attempts).toBe(2);
  expect(readFileSync(doc, "utf8")).toBe(proposed);
  expect(await listDecisionEvents(doc)).toEqual([DECISION]);
  expect(await readDecisionRecoveryEvents(doc)).toEqual([SECOND_DECISION]);
  if (result.status !== "audit-failed") throw new Error("expected an audit failure");
  expect(directAuditFailureGuidance(result)).toEqual([
    "  document was retained because its decision-history state could not be safely reversed",
    "  missing decision evidence was queued for retry by the next ACM editor; do not restore the backup",
  ]);
});

test("a partial audit reports when its retry evidence cannot be stored", async () => {
  const before = "old wording\n";
  const proposed = "new wording\n";
  writeFileSync(doc, before);
  let attempts = 0;
  const blockedConfig = join(dir, "blocked-config");
  writeFileSync(blockedConfig, "not a directory");
  process.env.XDG_CONFIG_HOME = blockedConfig;

  const result = await writeDirectWithAudit(
    doc,
    before,
    proposed,
    [DECISION, SECOND_DECISION],
    async (path, events) => {
      attempts += 1;
      if (attempts === 1) await appendDecisionEvent(path, events[0]);
      throw new Error("audit remains unavailable");
    },
  );

  expect(result).toEqual({
    status: "audit-failed",
    restored: false,
    message: "audit remains unavailable",
    retainedForAuditConsistency: true,
    auditRecovery: {
      status: "failed",
      decisionEventIds: [SECOND_DECISION.id],
      message: expect.stringContaining("not a directory"),
    },
  });
  expect(readFileSync(doc, "utf8")).toBe(proposed);
  expect(await listDecisionEvents(doc)).toEqual([DECISION]);
  if (result.status !== "audit-failed") throw new Error("expected an audit failure");
  expect(directAuditFailureGuidance(result)).toEqual([
    "  document was retained because its decision-history state could not be safely reversed",
    expect.stringContaining(
      "missing decision evidence could not be queued: ENOTDIR: not a directory",
    ),
  ]);
});

test("direct transactions serialize the document write and audit append", async () => {
  const before = "first old\nstable\nsecond old\n";
  writeFileSync(doc, before);
  let auditEntered!: () => void;
  const auditDidEnter = new Promise<void>((resolve) => {
    auditEntered = resolve;
  });
  let releaseAudit!: () => void;
  const auditMayFinish = new Promise<void>((resolve) => {
    releaseAudit = resolve;
  });

  const first = writeDirectWithAudit(
    doc,
    before,
    "first new\nstable\nsecond old\n",
    [DECISION],
    async () => {
      auditEntered();
      await auditMayFinish;
      return { appended: 1 };
    },
  );
  await auditDidEnter;
  let secondFinished = false;
  const second = writeDirectWithAudit(
    doc,
    before,
    "first old\nstable\nsecond new\n",
    [],
  ).then((result) => {
    secondFinished = true;
    return result;
  });
  await Bun.sleep(20);

  expect(secondFinished).toBe(false);
  releaseAudit();
  expect(await first).toEqual({
    status: "written",
    content: "first new\nstable\nsecond old\n",
  });
  expect(await second).toEqual({
    status: "written",
    content: "first new\nstable\nsecond new\n",
  });
  expect(readFileSync(doc, "utf8")).toBe("first new\nstable\nsecond new\n");
});

test("decisions --json reads the complete persisted event on a cold CLI start", async () => {
  await appendDecisionEvent(doc, DECISION);

  const result = run("decisions", "--json");

  expect(result).toEqual({
    code: 0,
    out: `${JSON.stringify({ decisionEvents: [DECISION] }, null, 2)}\n`,
    err: "",
  });
});

test("decisions names the paragraph of a comment that was on no highlight", async () => {
  await appendDecisionEvent(doc, { ...DECISION, anchor: "", paragraph: "The mill closed." });

  expect(run("decisions").out).toEndWith(" — The mill closed.\n");
});

test("decisions --json returns valid events plus complete corruption diagnostics", async () => {
  await appendDecisionEvent(doc, DECISION);
  appendFileSync(decisionLogPath(doc), "{broken\n");

  const result = run("decisions", "--json");

  expect(result).toEqual({
    code: 0,
    out: `${JSON.stringify(
      {
        decisionEvents: [DECISION],
        decisionHistoryIssues: [
          {
            line: 2,
            code: "invalid-json",
            message: "Decision history line 2 contains invalid JSON.",
          },
        ],
      },
      null,
      2,
    )}\n`,
    err: "",
  });
});

test("decisions text output warns about corruption while listing valid events", async () => {
  await appendDecisionEvent(doc, DECISION);
  appendFileSync(decisionLogPath(doc), `${JSON.stringify({ id: "broken" })}\n`);

  const result = run("decisions");

  expect(result.code).toBe(0);
  expect(result.out).toContain(`${DECISION.timestamp}  ${DECISION.actor}  ${DECISION.action}`);
  expect(result.err).toBe(
    "acm decisions: warning: Decision history line 2 is not a valid decision event.\n",
  );
});

test("threads reads the same per-document seen slice as the GUI", () => {
  const content = "{==Same prose==}{>>@maya: Same comment<<}\n";
  const first = doc;
  const second = join(dir, "second.md");
  writeFileSync(first, content);
  writeFileSync(second, content);
  const configDir = join(dir, "config", "acm");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "settings.json"),
    JSON.stringify({
      seenByDocument: {
        [resolve(first)]: [commentKey({ author: "maya", body: "Same comment" })],
        [resolve(second)]: [],
      },
    }),
  );

  doc = first;
  const seen = run("threads");
  doc = second;
  const unseen = run("threads");

  expect(seen.code).toBe(0);
  expect(seen.out).toContain("[seen]");
  expect(seen.out).toContain("1 threads, 0 unseen");
  expect(unseen.code).toBe(0);
  expect(unseen.out).not.toContain("[seen]");
  expect(unseen.out).toContain("1 threads, 1 unseen");
}, 15_000);

test("threads counts a suggestion as unseen only once the person has commented on it, until it is marked seen", () => {
  const content = "Walk {++at dawn++}{>>@claude: earlier?<<}{>>@Sam: yes<<}, then {--slowly--}{>>@claude: cut?<<} home.\n";
  writeFileSync(doc, content);
  const configDir = join(dir, "config", "acm");
  mkdirSync(configDir, { recursive: true });
  const threadsWith = (seen: Iterable<string>) => {
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ settings: { author: "Sam" }, seenByDocument: { [resolve(doc)]: [...seen] } }),
    );
    const { code, out } = run("threads");
    expect(code).toBe(0);
    return out.trim().split("\n");
  };

  const before = threadsWith([]);
  expect(before[0]).toContain("[suggestion] [your turn]");
  expect(before[1]).toContain("[suggestion]");
  expect(before.at(-1)).toBe("2 threads, 1 unseen, 1 your turn");

  const after = threadsWith(withCardSeen(new Set(), groupCards(scanTokens(content), content)[0], true));
  expect(after[0]).toContain("[suggestion] [seen] [your turn]");
  expect(after[1]).not.toContain("[seen]");
  expect(after.at(-1)).toBe("2 threads, 0 unseen, 1 your turn");
}, 15_000);

test("threads marks the agent's turn by the editor's author name (#31)", () => {
  writeFileSync(doc, "{==one==}{>>@claude: tighten?<<}{>>@Luis: yes<<} and {==two==}{>>@Luis: why?<<}{>>@claude: because<<}\n");
  const configDir = join(dir, "config", "acm");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "settings.json"), JSON.stringify({ settings: { author: "Luis" } }));

  const result = run("threads");

  expect(result.code).toBe(0);
  const lines = result.out.trim().split("\n");
  expect(lines[0]).toEndWith("[your turn]  ⟦one⟧ tighten?");
  expect(lines[1]).not.toContain("[your turn]");
  expect(lines.at(-1)).toBe("2 threads, 2 unseen, 1 your turn");
}, 15_000);

test("threads marks a thread waiting on a requested edit (#76)", () => {
  writeFileSync(doc, "{==wordy==}{>>@claude: tighten?<<}{>>@You: please suggest an edit<<}\n");

  const result = run("threads");

  expect(result.code).toBe(0);
  expect(result.out).toContain("[edit requested]");
}, 15_000);

test("accept persists a complete CLI decision only after the edit lands", async () => {
  const before = "Before {==old words==}{>>@maya: SUGGEST: new words<<} after.\n";
  writeFileSync(doc, before);
  const comment = scanTokens(before).find(
    (token): token is CommentToken => token.type === "comment",
  )!;
  const [thread] = groupThreads([comment], before);

  const result = run("accept", "new words", "--author", "Reviewer");

  expect(result.code).toBe(0);
  expect(readFileSync(doc, "utf8")).toBe("Before new words after.\n");
  expect(await listDecisionEvents(doc)).toEqual([
    {
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "accept",
      actor: "Reviewer",
      source: "cli",
      target: {
        kind: "suggestion",
        id: comment.id,
        threadId: thread.id,
        beforeFrom: 7,
        beforeTo: 53,
        afterFrom: 7,
        afterTo: 16,
      },
      anchor: "old words",
      originalText: "old words",
      proposedText: "new words",
      resultingText: "new words",
      proposer: "maya",
      comments: [{ author: "maya", body: "SUGGEST: new words" }],
    },
  ]);
});

test("a direct CLI audit failure restores the document instead of losing its decision", async () => {
  const before = "Before {==old words==}{>>@maya: SUGGEST: new words<<} after.\n";
  writeFileSync(doc, before);
  mkdirSync(join(dir, ".acm"), { recursive: true });
  // A file where the decisions directory must be makes the append fail after
  // the document write, exercising the real direct-CLI boundary.
  writeFileSync(join(dir, ".acm", "decisions"), "blocked");

  const result = run("accept", "new words", "--author", "Reviewer");

  expect(result.code).not.toBe(0);
  expect(readFileSync(doc, "utf8")).toBe(before);
  expect(result.err).toContain("decision history could not be persisted");
  expect(result.err).toContain("document was restored");
});

test("resolve persists the removed thread markup and retained anchor prose", async () => {
  const before = "Before {==wording==}{>>@maya: Discuss this<<} after.\n";
  writeFileSync(doc, before);
  const comment = scanTokens(before).find(
    (token): token is CommentToken => token.type === "comment",
  )!;
  const [thread] = groupThreads([comment], before);

  const result = run("resolve", "Discuss this", "--author", "Reviewer");

  expect(result.code).toBe(0);
  expect(readFileSync(doc, "utf8")).toBe("Before wording after.\n");
  expect(await listDecisionEvents(doc)).toEqual([
    {
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "resolve",
      actor: "Reviewer",
      source: "cli",
      target: {
        kind: "thread",
        id: thread.id,
        threadId: thread.id,
        commentId: comment.id,
        beforeFrom: 7,
        beforeTo: 45,
      },
      anchor: "wording",
      originalText: "{==wording==}{>>@maya: Discuss this<<}",
      proposedText: null,
      resultingText: "wording",
      comments: [{ author: "maya", body: "Discuss this" }],
    },
  ]);
});

test("reject persists the declined proposal and retained original wording", async () => {
  const before = "Before {==old words==}{>>@maya: SUGGEST: new words<<} after.\n";
  writeFileSync(doc, before);
  const comment = scanTokens(before).find(
    (token): token is CommentToken => token.type === "comment",
  )!;
  const [thread] = groupThreads([comment], before);

  const result = run("reject", "new words", "--author", "Reviewer");

  expect(result.code).toBe(0);
  expect(readFileSync(doc, "utf8")).toBe("Before old words after.\n");
  expect(await listDecisionEvents(doc)).toEqual([
    {
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "reject",
      actor: "Reviewer",
      source: "cli",
      target: {
        kind: "suggestion",
        id: comment.id,
        threadId: thread.id,
        beforeFrom: 7,
        beforeTo: 53,
        afterFrom: 7,
        afterTo: 16,
      },
      anchor: "old words",
      originalText: "old words",
      proposedText: "new words",
      resultingText: "old words",
      proposer: "maya",
      comments: [{ author: "maya", body: "SUGGEST: new words" }],
    },
  ]);
});

test("accepting a suggestion group records every applied member with its group identity", async () => {
  const before =
    "First {==old one==}{>>@maya: SUGGEST[g:pair]: new one<<}.\n\n" +
    "Second {==old two==}{>>@maya: SUGGEST[g:pair]: new two<<}.\n";
  writeFileSync(doc, before);
  const comments = scanTokens(before).filter(
    (token): token is CommentToken => token.type === "comment",
  );
  const threads = groupThreads(comments, before);

  const result = run("accept", "--group", "pair", "--author", "Reviewer");

  expect(result.code).toBe(0);
  expect(readFileSync(doc, "utf8")).toBe("First new one.\n\nSecond new two.\n");
  expect(await listDecisionEvents(doc)).toEqual(
    comments.map((comment, index) => ({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "accept",
      actor: "Reviewer",
      source: "cli",
      target: {
        kind: "suggestion",
        id: comment.id,
        threadId: threads[index].id,
        groupId: "pair",
        beforeFrom: index === 0 ? 6 : 66,
        beforeTo: index === 0 ? 56 : 116,
        afterFrom: index === 0 ? 6 : 23,
        afterTo: index === 0 ? 13 : 30,
      },
      anchor: index === 0 ? "old one" : "old two",
      originalText: index === 0 ? "old one" : "old two",
      proposedText: index === 0 ? "new one" : "new two",
      resultingText: index === 0 ? "new one" : "new two",
      proposer: "maya",
      comments: [{ author: "maya", body: comment.body }],
    })),
  );
});

describe("acm reply dispatch", () => {
  test("bare reply threads a comment onto the matched thread", () => {
    const r = run("reply", "is this clear?", "yes — resolving");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toContain("<<}{>>@claude: yes — resolving<<}");
    expect(r.out).toContain("acm reply: replied to");
  });

  test("comment --reply threads the same single reply", () => {
    const r = run("comment", "--reply", "is this clear?", "ack");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "Prose under review.{>>@luis: is this clear?<<}{>>@claude: ack<<}\n",
    );
    // pins the cmd-for-messages contract: the verb reports itself as `comment`,
    // not the internal `op` name it dispatches to.
    expect(r.out).toContain("acm comment: replied to");
  });

  test("comment -r is the short spelling of --reply", () => {
    const r = run("comment", "-r", "is this clear?", "ack");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "Prose under review.{>>@luis: is this clear?<<}{>>@claude: ack<<}\n",
    );
  });

  test("bare comment anchors a NEW comment on the unique prose span (#42)", () => {
    const r = run("comment", "under review", "which review?");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "Prose {==under review==}{>>@claude: which review?<<}.{>>@luis: is this clear?<<}\n",
    );
    expect(r.out).toContain('acm comment: comment anchored on "under review" as @claude');
  });

  test("comment --group tags the new comment as a NOTE group member (#77)", () => {
    const r = run("comment", "under review", "which review?", "--group", "pass1");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "Prose {==under review==}{>>@claude: NOTE[g:pass1]: which review?<<}.{>>@luis: is this clear?<<}\n",
    );
  });

  test("reply --group speaks for the whole group, and so does an answer to what was said there (#97)", () => {
    const edits = "{==plot==}{>>@claude: SUGGEST[g:one-name]: garden<<} and {==patch==}{>>@claude: SUGGEST[g:one-name]: garden<<}\n";
    writeFileSync(doc, edits);

    expect(run("reply", "--group", "one-name", "Four names for one place.").code).toBe(0);
    const asked = readFileSync(doc, "utf8").replace("place.<<}", "place.<<}{>>@You: NOTE[g:one-name]: Why not plot?<<}");
    writeFileSync(doc, asked);
    expect(run("threads").out).toContain("[group one-name] [about the group]");
    expect(run("reply", "Why not plot?", "It is not only for growing.").code).toBe(0);

    expect(readFileSync(doc, "utf8")).toBe(
      asked.replace("plot?<<}", "plot?<<}{>>@claude: NOTE[g:one-name]: It is not only for growing.<<}"),
    );
  });

  test("a suggestion, or a reply about one edit, keeps to its thread", () => {
    const talk = "{==plot==}{>>@claude: SUGGEST[g:g1]: garden<<}{>>@You: NOTE[g:g1]: Why?<<}";
    writeFileSync(doc, `${talk} and {==patch==}{>>@claude: SUGGEST[g:g1]: garden<<}{>>@You: only here<<}\n`);

    run("reply", "only here", "Yes.");
    run("reply", "Why?", "SUGGEST: bed");

    expect(readFileSync(doc, "utf8")).toBe(
      `${talk}{>>@claude: SUGGEST: bed<<} and {==patch==}{>>@claude: SUGGEST[g:g1]: garden<<}{>>@You: only here<<}{>>@claude: Yes.<<}\n`,
    );
  });

  test("a reply to a group names no thread: with a phrase as well it writes nothing", () => {
    const r = run("reply", "is this clear?", "ack", "--group", "pass1");
    expect(r.code).toBe(1);
    expect(r.err).toContain('acm reply --group <id> "<text>"');
    expect(readFileSync(doc, "utf8")).toBe(DOC);
  });

  test("bare comment on a span that is not in the prose fails and writes nothing", () => {
    const r = run("comment", "is this clear?", "ack");
    expect(r.code).toBe(1);
    expect(r.err).toContain('"is this clear?" occurs 0 times as a wrappable span');
    expect(readFileSync(doc, "utf8")).toBe(DOC);
  });

  test("comment --reply with missing args exits non-zero with its own usage", () => {
    const r = run("comment", "--reply", "only-a-phrase");
    expect(r.code).toBe(1);
    expect(r.err).toContain('usage: acm comment --reply "<phrase>" "<text>"');
  });

  test("a pasted blank-line reply survives CLI insertion and a cold file reload", () => {
    const body = "first line\n\nsecond line";

    const result = run("reply", "is this clear?", body);

    expect(result.code).toBe(0);
    const reloaded = readFileSync(doc, "utf8");
    expect(reloaded).toContain("{>>@claude: ~acm1~first line\\n\\nsecond line<<}");
    expect(
      scanTokens(reloaded)
        .filter((token): token is CommentToken => token.type === "comment")
        .map((comment) => comment.body),
    ).toEqual(["is this clear?", body]);
  });

  test("reply --batch applies the edits.json batch", () => {
    const r = run("reply", "--batch", edits);
    expect(r.code).toBe(0);
    expect(r.out).toContain("applied 1/1");
    expect(readFileSync(doc, "utf8")).toContain("{>>@claude: yes<<}");
  });

  test("reply --batch canonicalises a multiline comment before a cold reload", () => {
    writeFileSync(
      edits,
      JSON.stringify([
        {
          id: "multiline",
          match: "is this clear?",
          insert: "{>>@claude: First paragraph.\n\nSecond paragraph.<<}",
        },
      ]),
    );

    const result = run("reply", "--batch", edits);
    const reloaded = readFileSync(doc, "utf8");
    const added = scanTokens(reloaded).find(
      (token): token is CommentToken =>
        token.type === "comment" && token.author === "claude" && token.body.startsWith("First"),
    );

    expect(result.code).toBe(0);
    expect(added?.body).toBe("First paragraph.\n\nSecond paragraph.");
    expect(reloaded).not.toContain("{>>@claude: First paragraph.\n\nSecond paragraph.<<}");
  });

  test("reply --batch re-run skips idempotently", () => {
    run("reply", "--batch", edits);
    const r = run("reply", "--batch", edits);
    expect(r.code).toBe(0);
    expect(r.out).toContain("skipped 1 (idempotent)");
  });

  test("deprecated `apply <edits.json>` still batches, with a stderr notice", () => {
    const r = run("apply", edits);
    expect(r.code).toBe(0);
    expect(r.err).toContain("deprecated");
    expect(readFileSync(doc, "utf8")).toContain("{>>@claude: yes<<}");
  });

  test("`apply --batch <edits.json>` (the advertised migration, half-taken) also works", () => {
    const r = run("apply", "--batch", edits);
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toContain("{>>@claude: yes<<}");
  });

  test("bare reply with missing args exits non-zero with reply-spelled usage", () => {
    const r = run("reply", "only-a-phrase");
    expect(r.code).toBe(1);
    expect(r.err).toContain('usage: acm reply "<phrase>" "<text>"');
  });
});

describe("acm verbs over an underlined <u> span (#38)", () => {
  const U_DOC = "The plan is <u>really important</u> for the team.\n";

  test("comment anchors on a span that includes both tags", () => {
    writeFileSync(doc, U_DOC);
    const r = run("comment", "<u>really important</u>", "why underline?");
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(readFileSync(doc, "utf8")).toBe(
      "The plan is {==<u>really important</u>==}{>>@claude: why underline?<<} for the team.\n",
    );
  });

  test("comment anchors on the text inside the tags, leaving them outside the highlight", () => {
    writeFileSync(doc, U_DOC);
    const r = run("comment", "really important", "inner");
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(readFileSync(doc, "utf8")).toBe(
      "The plan is <u>{==really important==}{>>@claude: inner<<}</u> for the team.\n",
    );
  });

  test("a span that splits a tag is refused and writes nothing", () => {
    writeFileSync(doc, U_DOC);
    const r = run("comment", "u>really important", "split");
    expect(r.code).toBe(1);
    expect(r.err).toContain('"u>really important" occurs 0 times as a wrappable span');
    expect(readFileSync(doc, "utf8")).toBe(U_DOC);
  });

  test("suggest over a span containing <u>, then accept, writes the replacement", () => {
    writeFileSync(doc, U_DOC);
    const s = run("suggest", "is <u>really important</u> for", "is <u>vital</u> for");
    expect([s.code, s.err]).toEqual([0, ""]);
    const a = run("accept", "vital");
    expect([a.code, a.err]).toEqual([0, ""]);
    expect(readFileSync(doc, "utf8")).toBe("The plan is <u>vital</u> for the team.\n");
  });

  test("heal finds nothing to repair in a doc with <u> spans", () => {
    writeFileSync(doc, U_DOC);
    const r = run("heal");
    expect(r.code).toBe(0);
    expect(r.out).toContain("healed 0 of 0 markup issues (0 remain)");
    expect(readFileSync(doc, "utf8")).toBe(U_DOC);
  });
});

describe("acm spell suggest (#29)", () => {
  test("writes one grouped SUGGEST card per flagged occurrence, top suggestion as the fix", () => {
    writeFileSync(doc, "We recieve it. Recieve `recieve` code.\n");
    const r = run("spell", "suggest");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "We {==recieve==}{>>@claude: SUGGEST[g:spelling]: receive<<} it. " +
        "{==Recieve==}{>>@claude: SUGGEST[g:spelling]: Receive<<} `recieve` code.\n",
    );
    expect(r.out).toContain("acm spell suggest: 2 SUGGEST[g:spelling] cards");
  });

  test("only the named words get cards", () => {
    writeFileSync(doc, "We recieve teh parcel.\n");
    const r = run("spell", "suggest", "teh");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "We recieve {==teh==}{>>@claude: SUGGEST[g:spelling]: ten<<} parcel.\n",
    );
  });

  test("a re-run adds nothing: words already inside cards are skipped", () => {
    writeFileSync(doc, "We recieve it.\n");
    run("spell", "suggest");
    const once = readFileSync(doc, "utf8");
    const r = run("spell", "suggest");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(once);
    expect(r.out).toContain("skipped 1 inside existing markup: recieve");
  });

  test("a word with no suggestion is reported, not carded", () => {
    writeFileSync(doc, "The qzxqzxq word.\n");
    const r = run("spell", "suggest");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe("The qzxqzxq word.\n");
    expect(r.out).toContain("no suggestion for: qzxqzxq");
  });

  test("--group names the group", () => {
    writeFileSync(doc, "We recieve it.\n");
    const r = run("spell", "suggest", "--group", "typos");
    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(
      "We {==recieve==}{>>@claude: SUGGEST[g:typos]: receive<<} it.\n",
    );
  });
});

describe("acm import", () => {
  test("imports an exported Google Doc DOCX with comments without an external converter", () => {
    const source = join(dir, "review.docx");
    const output = join(dir, "review.md");
    const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:commentRangeStart w:id="7"/>
            <w:r><w:t>Keep this sentence.</w:t></w:r>
            <w:commentRangeEnd w:id="7"/>
          </w:p>
        </w:body>
      </w:document>`;
    const commentsXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:comment w:id="7" w:author="Luis"><w:p><w:r><w:t>Make this clearer.</w:t></w:r></w:p></w:comment>
      </w:comments>`;
    writeFileSync(
      source,
      zipSync({
        "word/document.xml": strToU8(documentXml),
        "word/comments.xml": strToU8(commentsXml),
      }),
    );

    const env: Record<string, string | undefined> = { ...process.env, HOME: dir };
    delete env.ACM_CONVERTER;
    const p = Bun.spawnSync(["bun", CLI, "import", source, output], {
      cwd: resolve(import.meta.dir, "../.."),
      env,
      timeout: 15_000,
    });

    expect(p.exitCode).toBe(0);
    expect(p.stderr.toString()).toBe("");
    expect(readFileSync(output, "utf8")).toBe(
      "{==Keep this sentence.==}{>>@Luis: Make this clearer.<<}\n",
    );
    expect(p.stdout.toString()).toContain("comments: 1 (1 anchored, 0 point)");
    expect(p.stdout.toString()).toContain("markup diagnostics: 0 (clean)");
  });
});

// #27: a write that adds a SUGGEST the parser won't apply, or markup the heal check
// flags, must say so — naming the thread and why — instead of only leaving the
// "applicable SUGGEST cards" count unmoved. The write still lands (exit 0): it has
// happened by the time the check runs, so a non-zero exit would invite a retry
// that duplicates it.
describe("acm write lint (#27)", () => {
  const HEADING_DOC = "Intro.\n\n## {==Wrapping up==}{>>@luis: this heading is weak<<}\n\nBody text.\n";
  const POINT_DOC = "Intro.\n\n## Wrapping up{>>@luis: this heading is weak<<}\n\nBody text.\n";
  const WARNING_HEAD = "warning: this write added 1 problem the editor will flag. It is written; fix it before the person reviews it:\n";

  /** The comment whose body starts with `start`, with the id of its thread. */
  function commentIn(text: string, start: string): { id: string; threadId: string } {
    const comments = scanTokens(text).filter((t): t is CommentToken => t.type === "comment");
    const comment = comments.find((c) => c.body.startsWith(start));
    if (!comment) throw new Error(`no comment starting ${JSON.stringify(start)} in ${JSON.stringify(text)}`);
    const thread = groupThreads(comments, text).find((th) => th.comments.includes(comment));
    if (!thread) throw new Error("comment has no thread");
    return { id: comment.id, threadId: thread.id };
  }

  test("a reply whose text repeats the @author: prefix warns that it hides the SUGGEST", () => {
    writeFileSync(doc, HEADING_DOC);

    const r = run("reply", "this heading is weak", "@claude: SUGGEST: ## Two threads: what to keep");

    const written = readFileSync(doc, "utf8");
    const c = commentIn(written, "@claude: SUGGEST:");
    expect(r.code).toBe(0);
    expect(written).toContain("{>>@claude: @claude: SUGGEST: ## Two threads: what to keep<<}");
    expect(r.err).toBe(
      `acm reply: ${WARNING_HEAD}` +
        `  line 3, thread #${c.threadId} on ⟦Wrapping up⟧, comment #${c.id} "@claude: SUGGEST: ## Two threads: what to keep": ` +
        'its text starts with "@claude:", which acm already writes as the author, so the SUGGEST: behind it is hidden and it shows as a plain note with no Apply — start the text with "SUGGEST:"\n',
    );
    expect(r.out.split("\n").at(-2)).toBe(
      "  comments: 2 | applicable SUGGEST cards: 0 | ⚠ 1 new SUGGEST won't apply",
    );
  });

  test("a SUGGEST reply on a point comment warns that there is no span to apply it to", () => {
    writeFileSync(doc, POINT_DOC);

    const r = run("reply", "this heading is weak", "SUGGEST: Two threads");

    const c = commentIn(readFileSync(doc, "utf8"), "SUGGEST:");
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `acm reply: ${WARNING_HEAD}` +
        `  line 3, thread #${c.threadId} (point comment, no span), comment #${c.id} "SUGGEST: Two threads": ` +
        'the thread it joins has no {==span==}, so this SUGGEST has nothing to apply to — anchor it with `acm suggest "<span>" "<new wording>"` instead\n',
    );
    expect(r.out.split("\n").at(-2)).toBe(
      "  comments: 2 | applicable SUGGEST cards: 0 | ⚠ 1 new SUGGEST won't apply",
    );
  });

  test("a suggest whose replacement carries markup delimiters reports the validator's reason", () => {
    writeFileSync(doc, "Intro.\n\nThe second paragraph says hello.\n");

    const r = run("suggest", "says hello", "says {++hi");

    const c = commentIn(readFileSync(doc, "utf8"), "SUGGEST:");
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `acm suggest: ${WARNING_HEAD}` +
        `  line 3, thread #${c.threadId} on ⟦says hello⟧ "SUGGEST: says {++hi": ` +
        "SUGGEST replacement contains CriticMarkup delimiters, so applying it would break the markup — rewrite it\n",
    );
    expect(r.out.split("\n").at(-2)).toBe(
      "  comments: 1 | applicable SUGGEST cards: 0 | ⚠ 1 new SUGGEST won't apply",
    );
  });

  test("a new comment that repeats its own author prefix warns as a markup problem, not a SUGGEST", () => {
    writeFileSync(doc, HEADING_DOC);

    const r = run("reply", "this heading is weak", "@claude: agreed, it undersells the section");

    const c = commentIn(readFileSync(doc, "utf8"), "@claude: agreed");
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `acm reply: ${WARNING_HEAD}` +
        `  line 3, thread #${c.threadId} on ⟦Wrapping up⟧, comment #${c.id} "@claude: agreed, it undersells the section": ` +
        'its text starts with "@claude:", which acm already writes as the author, so it reads "@claude: @claude: …" — drop the prefix from the text\n',
    );
    expect(r.out.split("\n").at(-2)).toBe(
      "  comments: 2 | applicable SUGGEST cards: 0 | ⚠ 1 new markup problem",
    );
  });

  test("a batch insert that leaves a delimiter dangling is refused, naming its line", () => {
    writeFileSync(doc, HEADING_DOC);
    writeFileSync(
      edits,
      JSON.stringify([{ id: "t1", match: "this heading is weak", insert: " {==half an anchor" }]),
    );

    const r = run("reply", "--batch", edits);

    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: HEADING_DOC });
    expect(r.err).toBe(
      "acm reply: nothing written, 1 to fix:\n" +
        '  ✗ t1: line 3 "## {==Wrapping up==}{>>@luis: this heading is weak<<} {==half an anchor": ' +
        "highlight doesn't close in this paragraph — its {== renders raw\n",
    );
  });

  test("two halves of a comment are refused, though together they make one", () => {
    writeFileSync(doc, HEADING_DOC);
    const halves = ["{>>@claude: first", " second<<}"].map((insert) => ({ match: "this heading is weak", insert }));
    writeFileSync(edits, JSON.stringify(halves));

    const r = run("reply", "--batch", edits);

    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: HEADING_DOC });
    expect(r.err).toContain("#1: ");
  });

  test("a batch names an item that would leave raw braces beside one that matches nothing", () => {
    writeFileSync(doc, HEADING_DOC);
    writeFileSync(
      edits,
      JSON.stringify([["reply", "gone", "ok"], { id: "t2", match: "this heading is weak", insert: " {==half an anchor" }]),
    );

    const r = run("reply", "--batch", edits);

    expect(r.err).toContain("nothing written, 2 to fix:");
    expect(r.err).toContain('#1 reply gone: "gone" matched 0 threads');
    expect(r.err).toContain("t2: line 3");
  });

  test("problems already in the doc are not reported for a clean write", () => {
    writeFileSync(
      doc,
      "Intro {==left open.\n\n" +
        "## Wrapping up{>>@luis: SUGGEST: Closing<<}\n\n" +
        "Body {==text==}{>>@luis: is this clear?<<}\n",
    );

    const r = run("reply", "is this clear?", "SUGGEST: words");

    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out.split("\n").at(-2)).toBe("  comments: 3 | applicable SUGGEST cards: 1");
  });

  test("a doubled prefix inside a code span is an example, not a warning", () => {
    writeFileSync(doc, HEADING_DOC);
    writeFileSync(
      edits,
      JSON.stringify([{ id: "t1", match: "this heading is weak", insert: " Avoid `{>>@claude: @claude: hi<<}`." }]),
    );

    const r = run("reply", "--batch", edits);

    expect(r.code).toBe(0);
    expect(readFileSync(doc, "utf8")).toContain("Avoid `{>>@claude: @claude: hi<<}`.");
    expect(r.err).toBe("");
    expect(r.out.split("\n").at(-2)).toBe("  comments: 2 | applicable SUGGEST cards: 0");
  });

  test("a rewrite that spans an old problem (wrap) does not report it as new", () => {
    // Long enough that the diff gives up on per-character ranges and returns the
    // whole paragraph as one changed range, with the old {== inside it.
    const long = "word ".repeat(600).trim();
    writeFileSync(doc, `${long} {==left open ${long}\n`);

    const r = run("wrap", "20");

    const written = readFileSync(doc, "utf8");
    expect(r.code).toBe(0);
    expect(written.startsWith("word word word word\n")).toBe(true);
    expect(written.split("\n").length).toBeGreaterThan(300);
    expect(written).toContain("{==left");
    expect(r.err).toBe("");
    expect(r.out.split("\n").at(-2)).toBe("  comments: 0 | applicable SUGGEST cards: 0");
  });

  test("a batch that edits two threads blames its own broken insert, not an old problem between them", () => {
    writeFileSync(
      doc,
      "First {==one==}{>>@luis: early<<} end.\n\n" +
        "Middle {==left open here.\n\n" +
        "Last {==two==}{>>@luis: late<<} end.\n",
    );
    writeFileSync(
      edits,
      JSON.stringify([
        { id: "t1", match: "early", insert: " {++oops" },
        { id: "t2", match: "late", insert: "{>>@claude: fine<<}" },
      ]),
    );

    const r = run("reply", "--batch", edits);

    expect(r.code).toBe(1);
    expect(r.err).toBe(
      "acm reply: nothing written, 1 to fix:\n" +
        '  ✗ t1: line 1 "First {==one==}{>>@luis: early<<} {++oops end.": {++ never closes in this paragraph\n',
    );
  });

  test("a code example elsewhere with the same doubled prefix does not hide the new comment's warning", () => {
    writeFileSync(doc, `${HEADING_DOC}\nAvoid \`{>>@claude: @claude: agreed<<}\`.\n`);

    const r = run("reply", "this heading is weak", "@claude: agreed");

    const c = commentIn(readFileSync(doc, "utf8").split("Avoid")[0], "@claude: agreed");
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `acm reply: ${WARNING_HEAD}` +
        `  line 3, thread #${c.threadId} on ⟦Wrapping up⟧, comment #${c.id} "@claude: agreed": ` +
        'its text starts with "@claude:", which acm already writes as the author, so it reads "@claude: @claude: …" — drop the prefix from the text\n',
    );
  });

  test("a doubled prefix with a multi-word author is caught too", () => {
    writeFileSync(doc, HEADING_DOC);

    const r = run("reply", "this heading is weak", "@Jane Doe: agreed", "--author", "Jane Doe");

    const c = commentIn(readFileSync(doc, "utf8"), "@Jane Doe: agreed");
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `acm reply: ${WARNING_HEAD}` +
        `  line 3, thread #${c.threadId} on ⟦Wrapping up⟧, comment #${c.id} "@Jane Doe: agreed": ` +
        'its text starts with "@Jane Doe:", which acm already writes as the author, so it reads "@Jane Doe: @Jane Doe: …" — drop the prefix from the text\n',
    );
  });
});

describe("acm guide (#96)", () => {
  const GUIDE_DOC = "The {==mill==}{>>@claude: Which one?<<} closed {==in May==}{>>@claude: SUGGEST: in June<<}.\n";
  test("keeps an order beside the document, says where it stands, and takes it away", () => {
    writeFileSync(doc, GUIDE_DOC);
    expect(run("guide").out).toBe("no guided review\n");

    expect(run("guide", "in June", "Take or leave the month", "Which one", "Say which mill").code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe(GUIDE_DOC);
    expect(run("accept", "in June").code).toBe(0);

    const shown = run("guide").out;
    expect(shown).toContain("1. [settled] Take or leave the month\n2. [open] Say which mill  (#");
    expect(shown).toContain("2 steps, 1 open");
    expect(run("guide", "--clear").code).toBe(0);
    expect(run("guide").out).toBe("no guided review\n");
  });

  test.each([
    [["in June"], "usage: acm guide"],
    [["in June", "x", "--clear"], "usage: acm guide"],
    [["nothing like it", "x"], "matched 0 threads"],
    [["in June", "x", "SUGGEST: in June", "y"], "in the guide twice"],
  ])("%j is refused, and an earlier guide stays", (args, message) => {
    writeFileSync(doc, GUIDE_DOC);
    run("guide", "Which one", "Say which mill");
    const r = run("guide", ...args);
    expect([r.code, r.err]).toEqual([1, expect.stringContaining(message)]);
    expect(run("guide").out).toContain("1 step, 1 open");
  });
});

test("a direct write keeps the comments it drops, and a log that fails never undoes it (#108)", async () => {
  const before = "The {==old mill==}{>>@Luis: Which one?<<} closed.\n";
  const proposed = "The mill closed.\n";
  const kept: DecisionEvent[] = [];
  writeFileSync(doc, before);
  expect(
    await writeDirectWithAudit(doc, before, proposed, [], async (_doc, events) => {
      kept.push(...events);
      return { appended: events.length };
    }),
  ).toEqual({ status: "written", content: proposed });
  expect(kept.map((event) => [event.action, event.anchor, event.comments])).toEqual([
    ["delete", "old mill", [{ author: "Luis", body: "Which one?" }]],
  ]);

  writeFileSync(doc, before);
  expect(
    await writeDirectWithAudit(doc, before, proposed, [], async () => {
      throw new Error("log blocked");
    }),
  ).toEqual({ status: "written", content: proposed });
  expect(readFileSync(doc, "utf8")).toBe(proposed);
});

test("a direct write that stays although its decision could not be recorded still keeps the comments it drops (#108)", async () => {
  const before = "The {==old mill==}{>>@Luis: Which one?<<} closed.\n";
  const kept: DecisionEvent[] = [];
  writeFileSync(doc, before);
  const result = await writeDirectWithAudit(doc, before, "The mill closed.\n", [DECISION], async (_doc, events) => {
    if (events.some((event) => event.id === DECISION.id)) {
      writeFileSync(doc, "The mill closed for good.\n"); // so the write cannot be taken back
      throw new Error("audit blocked");
    }
    kept.push(...events);
    return { appended: events.length };
  });
  expect(result).toMatchObject({ status: "audit-failed", restored: false });
  expect(kept.map((event) => event.anchor)).toEqual(["old mill"]);
});

describe("acm suggest --after, --edit, --direct", () => {
  test("adds, rewords, then withdraws an addition, and records only the withdrawal as a decision", async () => {
    writeFileSync(doc, "The bed drains.\n");
    expect(run("suggest", "--after", "bed", " often").code).toBe(0);
    const reworded = run("suggest", "--edit", "often", " slowly");
    expect({ code: reworded.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 0, doc: "The bed{++ slowly++} drains.\n" });

    expect(run("reject", "slowly").code).toBe(0);

    expect(readFileSync(doc, "utf8")).toBe("The bed drains.\n");
    const events = JSON.parse(run("decisions", "--json").out).decisionEvents as DecisionEvent[];
    expect(events.map((e) => [e.action, e.actor, e.proposedText])).toEqual([["reject", "claude", " slowly"]]);
  });

  test("a reworded card whose thread the person answered says to reply", () => {
    writeFileSync(doc, "A {==wet==}{>>@claude: SUGGEST: sodden<<}{>>@luis: too strong<<} bed.\n");
    expect(run("suggest", "--edit", "sodden", "damp").out).toContain("@luis has the last word there: reply to say what changed");
  });

  test.each([
    [["comment", "--after", "Prose", "x"], "--after goes with acm suggest only"],
    [["suggest", "--after", "--edit", "Prose", "x"], "--after and --edit can't go together"],
    [["suggest", "--direct", "Prose", "x", "--group", "g"], "--group goes on a new suggestion"],
    [["suggest", "--edit", "Prose"], 'usage: acm suggest --edit "<phrase>" "<new wording>"'],
  ])("%j is refused and writes nothing", (args, message) => {
    const r = run(...args);
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: DOC });
    expect(r.err).toContain(message);
  });
});

describe("acm reply --batch with a whole round", () => {
  const ROUND_DOC =
    "# Beds\n\nI went the shop.\n\n{==![Bed](old.png)==}{>>@luis: use the new one<<}\n\n" +
    "The {==wet==}{>>@claude: SUGGEST: sodden<<}{>>@luis: too strong<<} bed {==drains==}{>>@luis: nice<<}.\n";
  const round = (items: unknown) => {
    writeFileSync(doc, ROUND_DOC);
    writeFileSync(edits, JSON.stringify(items));
    return run("reply", "--batch", edits);
  };

  test("replies, a new suggestion, an addition, a reword, a swap and a resolve land in one write", async () => {
    const r = round([
      ["suggest", "--after", "went", " to", "--group", "typos"],
      ["suggest", "--direct", "old.png", "new.png"],
      ["reply", "use the new one", "Swapped."],
      ["suggest", "--edit", "sodden", "damp"],
      ["reply", "too strong", "Now damp."],
      ["resolve", "nice"],
    ]);

    expect(r.code).toBe(0);
    expect(r.out).toContain("applied 6/6 in one write");
    expect(readFileSync(doc, "utf8")).toBe(
      "# Beds\n\nI {==went==}{>>@claude: SUGGEST[g:typos]: went to<<} the shop.\n\n" +
        "{==![Bed](new.png)==}{>>@luis: use the new one<<}{>>@claude: Swapped.<<}\n\n" +
        "The {==wet==}{>>@claude: SUGGEST: damp<<}{>>@luis: too strong<<}{>>@claude: Now damp.<<} bed drains.\n",
    );
    const events = (await listDecisionEvents(doc)).map((e) => e.action);
    expect(events).toEqual(["resolve"]);
  });

  test("the reason for a group made in the same batch goes with its first edit (#97)", () => {
    const r = round([
      ["suggest", "--after", "went", " to", "--group", "typos"],
      ["suggest", "I", "We", "--group", "typos"],
      ["reply", "--group", "typos", "Two slips."],
      ["reply", "--group", "typos", "Two slips."],
    ]);
    expect(r.out).toContain("applied 3/4 in one write, skipped 1");
    expect(readFileSync(doc, "utf8")).toContain(
      "{==I==}{>>@claude: SUGGEST[g:typos]: We<<} {==went==}{>>@claude: SUGGEST[g:typos]: went to<<}{>>@claude: NOTE[g:typos]: Two slips.<<}",
    );
    expect(run("reply", "--group", "typos", "Two slips.").out).toContain("no change");
    expect(round([["reply", "--group", "gone", "Why."]]).err).toContain('no edit or note is in group "gone"');
  });

  test("deciding one edit of a group leaves what was said about the group with the other (#97)", () => {
    writeFileSync(doc, "{==a==}{>>@claude: SUGGEST[g:x]: one<<}{>>@claude: NOTE[g:x]: why<<} and {==b==}{>>@claude: SUGGEST[g:x]: two<<}.\n");
    expect(run("accept", "one").code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe("one and {==b==}{>>@claude: SUGGEST[g:x]: two<<}{>>@claude: NOTE[g:x]: why<<}.\n");
  });

  test("names every item that can't be made, and writes none of them", () => {
    const r = round([
      ["reply", "nice", "Thanks."],
      ["reply", "gone", "x"],
      ["suggest", "e", "x"],
      ["wrap", "40"],
      ["suggest", "--afterr", "went", "x"],
      ["resolve", "nice", "--doc", "other.md"],
    ]);
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: ROUND_DOC });
    expect(r.err).toContain("nothing written, 5 to fix:");
    expect(r.err).toContain('#2 reply gone: "gone" matched 0 threads');
    expect(r.err).toMatch(/#3 suggest e: "e" occurs \d+ times/);
    expect(r.err).toContain("#4 wrap 40: a batch takes reply, comment, suggest, accept, reject, resolve");
    expect(r.err).toContain("#5 suggest --afterr went: acm: unknown option");
    expect(r.err).toContain("#6 resolve nice: an item takes the command's own words");
  });

  test("two items on the same text are refused, naming both", () => {
    const r = round([["resolve", "nice"], ["wrap"], ["reply", "nice", "Thanks."]]);
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: ROUND_DOC });
    expect(r.err).toContain("nothing written, 2 to fix:");
    expect(r.err).toContain("#1 resolve nice and #3 reply nice change the same text");
  });

  test("an item that opens a code block over another's suggestion is refused", () => {
    writeFileSync(doc, "Fence\n\nTarget.\n");
    writeFileSync(edits, JSON.stringify([["suggest", "--direct", "Fence", "```"], ["suggest", "Target", "Goal"]]));
    const r = run("reply", "--batch", edits);
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: "Fence\n\nTarget.\n" });
    expect(r.err).toContain("#2 suggest Target: another item opens a code block over it");
  });

  test.each([
    ["join two comments", "{==bed==}{>>@luis: first<<}xy{>>@luis: second<<}\n", [["suggest", "--direct", "x", ""], ["suggest", "--direct", "y", ""]]],
    ["join them with a decision", "{==bed==}{>>@luis: first<<}x{--y--}{>>@luis: second<<}\n", [["suggest", "--direct", "x", ""], ["accept", "y"]]],
    ["empty a commented span", "{==wet bed==}{>>@luis: note<<}\n", [["suggest", "--direct", "wet", ""], ["suggest", "--direct", "bed", ""]]],
  ])("direct changes that would only together %s are refused", (_, text, items) => {
    writeFileSync(doc, text);
    writeFileSync(edits, JSON.stringify(items));
    const r = run("reply", "--batch", edits);
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: text });
    expect(r.err).toContain("change the same text, or text that touches");
  });

  test("direct changes that would together write a comment are refused", () => {
    writeFileSync(doc, "Set {q>x>note<y<z}.\n");
    writeFileSync(edits, JSON.stringify(["q", "x", "y", "z"].map((s) => ["suggest", "--direct", s, ""])));
    expect(run("reply", "--batch", edits).err).toContain("together these items would turn plain text into a comment");
    expect(readFileSync(doc, "utf8")).toBe("Set {q>x>note<y<z}.\n");
  });

  test("direct changes and a decision that would together write a comment are refused", () => {
    // The same comment elsewhere is no reason to let this one through.
    const text = "Set {q>{--x--}>note<y<{--z--}}.\n\nReal {>>note<<}.\n";
    writeFileSync(doc, text);
    writeFileSync(edits, JSON.stringify([["suggest", "--direct", "q", ""], ["suggest", "--direct", "y", ""], ["accept", "x"], ["accept", "z"]]));
    expect(run("reply", "--batch", edits).err).toContain("turn plain text into a comment");
    expect(readFileSync(doc, "utf8")).toBe(text);
  });

  test("a direct change inside an example in code lands", () => {
    writeFileSync(doc, "Use `{++old++}`.\n");
    writeFileSync(edits, JSON.stringify([["suggest", "--direct", "old", "new"]]));
    expect(run("reply", "--batch", edits).code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe("Use `{++new++}`.\n");
  });

  test("two direct changes to words side by side land together", () => {
    writeFileSync(doc, "The wet bed.\n");
    writeFileSync(edits, JSON.stringify([["suggest", "--direct", "wet", "dry"], ["suggest", "--direct", "bed", "path"]]));
    expect(run("reply", "--batch", edits).code).toBe(0);
    expect(readFileSync(doc, "utf8")).toBe("The dry path.\n");
  });

  test("the same reply twice is written once, and said so", () => {
    const r = round([["reply", "nice", "Thanks."], ["reply", "nice", "Thanks."]]);
    expect(r.out).toContain("applied 1/2 in one write, skipped 1 (idempotent): #2 reply nice");
    expect(readFileSync(doc, "utf8").split("Thanks.")).toHaveLength(2);
  });

  test("an item after a flag is named by its words", () => {
    expect(round([["suggest", "--after", "gone", "x"]]).err).toContain('#1 suggest --after gone: "gone" occurs 0 times');
  });

  test("a file that is not a list is refused", () => {
    expect(round({ reply: "x" })).toMatchObject({ code: 1 });
  });
});

describe("acm heal --check", () => {
  const BAD = "A {==wet==}{>>@luis: hm<<} bed.\n\nThe {==wall.\n\nA note {>>@claude: SUGGEST: z<<}.\n";

  test("lists each problem with its line and reason, exits 1 and writes nothing", () => {
    writeFileSync(doc, BAD);
    const r = run("heal", "--check");
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: BAD });
    expect(r.out).toContain("line 3 ");
    expect(r.out).toContain("line 5, thread #");
    expect(r.out).toContain("2 markup problems, 2 after acm heal");
    expect(existsSync(join(dir, ".acm", "snapshots"))).toBe(false);
  });

  test("--json has the same problems", () => {
    writeFileSync(doc, BAD);
    const problems = JSON.parse(run("heal", "--check", "--json").out) as { line: number; suggestion: boolean }[];
    expect(problems.map((p) => [p.line, p.suggestion])).toEqual([[3, false], [5, true]]);
  });

  test("a clean document exits 0", () => {
    expect(run("heal", "--check")).toMatchObject({ code: 0, out: "acm heal: no markup problems\n" });
  });

  test("--check on another verb is refused before it writes", () => {
    const r = run("resolve", "is this clear?", "--check");
    expect({ code: r.code, doc: readFileSync(doc, "utf8") }).toEqual({ code: 1, doc: DOC });
  });
});
