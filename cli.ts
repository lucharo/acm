#!/usr/bin/env bun
// ── acm — the ACM command-line entry ──────────────────────────────────────────
// `acm` explains the tool. `acm edit` opens the document launcher, while
// `acm edit <file.md>` opens one explicitly named Markdown document. Agent verbs
// remain top-level because they operate on the document already open in ACM.

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { startServer } from "./server";
import { resolveAllowedHosts } from "./src/server/http";
import { tailscaleDnsName } from "./src/server/tailscale";
import { openBrowser } from "./src/server/browserOpen";
import { HELP_TEXT, OVERVIEW_TEXT, parseInvocation } from "./src/cli/invocation";
import { runProject } from "./src/cli/project";
import { isAgentVerb, runAgentVerb } from "./src/cli/verbs";
import { ACM_BUILD, ACM_VERSION } from "./src/version";
import { formatBuild } from "./src/buildInfo";
import { currentBuildInfo } from "./scripts/build-info";
import { prepareDocumentTarget } from "./src/server/documentTarget";
import { startLauncherServer } from "./src/server/launcher";
import { recordRecentDocument } from "./src/server/recent";
import { findUserReviewSkill, NO_REVIEW_PREFERENCES } from "./src/server/reviewSkill";
import {
  BACKGROUND,
  becomeHome,
  findAgain,
  isNewer,
  openInHome,
  runningHome,
  startHome,
  stopHome,
} from "./src/cli/background";
import {
  findEditorFor,
  agentAuthor,
  listenToEditor,
  servedDocumentMessage,
  servedOwnerOf,
  startDetachedEditor,
} from "./src/cli/agentListen";

function isBusyPort(error: unknown): boolean {
  return (error as { code?: string })?.code === "EADDRINUSE";
}

function startOnFreePort<T>(preferredPort: number, start: (port: number) => T): T {
  let port = preferredPort;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return start(port);
    } catch (error) {
      if (!isBusyPort(error)) throw error;
      port += 1;
    }
  }
  throw new Error("could not find a free port to listen on");
}

async function loadStaticAssets(): Promise<{
  staticDir: string;
  staticAssets?: Map<string, string>;
}> {
  let staticAssets: Map<string, string> | undefined;
  try {
    const mod = await import("./src/server/embedded.generated");
    staticAssets = mod.EMBEDDED_ASSETS as Map<string, string>;
  } catch {
    // Source mode uses the filesystem build in ./dist.
  }
  return { staticDir: resolve(import.meta.dir, "dist"), staticAssets };
}

const invocation = parseInvocation(process.argv.slice(2), isAgentVerb, process.env);

if (invocation.kind === "overview") {
  console.log(OVERVIEW_TEXT);
  process.exit(0);
}
if (invocation.kind === "help") {
  console.log(HELP_TEXT);
  process.exit(0);
}
if (invocation.kind === "version") {
  // A compiled binary carries its build origin; a source run reads its checkout.
  console.log(`acm ${ACM_VERSION} (${formatBuild(ACM_BUILD ?? currentBuildInfo(import.meta.dir))})`);
  process.exit(0);
}
if (invocation.kind === "verb-help") {
  console.log(invocation.text);
  process.exit(0);
}
if (invocation.kind === "error") {
  console.error(invocation.message);
  process.exit(2);
}
if (invocation.kind === "agent") {
  try {
    const { setEmbeddedDicts } = await import("./src/cli/spellEngine");
    const dicts = await import("./src/cli/dicts.generated");
    setEmbeddedDicts(dicts.EMBEDDED_DICTS);
  } catch {
    // Source mode resolves dictionaries from node_modules.
  }
  await runAgentVerb(invocation.verb, invocation.args);
  process.exit(0);
}

if (invocation.kind === "stop") {
  const home = await runningHome();
  if (home) await stopHome(home);
  console.log(home ? "Stopped ACM. Your documents are in their own files." : "ACM is not running in the background.");
  process.exit(0);
}

if (invocation.kind === "project") {
  process.exit(await runProject(invocation.command));
}

const assets = await loadStaticAssets();

if (invocation.kind === "serve") {
  // ADR-0007: one document behind an identity-aware proxy. No browser, no launcher,
  // no Recent Documents: this runs on a server.
  const { resolveServeOptions } = await import("./src/cli/serve");
  const serve = resolveServeOptions(invocation, process.env);
  if ("error" in serve) {
    console.error(serve.error);
    process.exit(2);
  }
  const target = prepareDocumentTarget(invocation.file, process.cwd(), "open-or-create");
  if (!target.ok) {
    console.error(`acm serve: ${target.message}`);
    process.exit(2);
  }
  try {
    const assetRoot = invocation.assetRoot ?? (process.env.ACM_ASSET_ROOT?.trim() || undefined);
    const acm = startServer({
      docPath: target.path,
      port: serve.port,
      hostname: serve.hostname,
      allowedHosts: serve.allowedHosts,
      assetRoot: assetRoot ? resolve(assetRoot) : undefined,
      proxyIdentity: serve.proxyIdentity,
      acceptAnyHost: serve.acceptAnyHost,
      ...assets,
    });
    const hosts = serve.allowedHosts.length ? serve.allowedHosts.join(", ") : "any the proxy forwards";
    console.log(
      `\n  ACM serving ${target.path}\n  on ${serve.hostname}:${acm.port}\n  ${serve.identityLine}\n  hosts: ${hosts}\n`,
    );
  } catch (error) {
    console.error(`acm serve: ${(error as Error).message}`);
    process.exit(1);
  }
  await new Promise<never>(() => {}); // the server runs until the process is stopped
}

const inBackground = process.env[BACKGROUND] === "1";
delete process.env[BACKGROUND];
// These choose how a server runs, so they ask for one of their own, in this terminal.
const separate =
  inBackground || invocation.port !== undefined || !!invocation.assetRoot || !!invocation.allowHosts || !!invocation.reviewSkill;
const preferredPort = invocation.port ?? 12000;
const assetRootRaw = invocation.assetRoot ?? (process.env.ACM_ASSET_ROOT?.trim() || undefined);
const assetRootArg = assetRootRaw ? resolve(assetRootRaw) : undefined;
const allowedHosts = resolveAllowedHosts({
  flags: invocation.allowHosts ?? [],
  env: process.env.ACM_ALLOWED_HOSTS,
  detect: tailscaleDnsName,
});
const remoteLine = allowedHosts.length ? `\n  also allowed: ${allowedHosts.join(", ")}` : "";
const rememberRecentDocument = async (documentPath: string, assetRoot?: string) => {
  // Its own image folder is only worth keeping where the next ACM would not use it anyway.
  if (await recordRecentDocument(documentPath, undefined, { assetRoot: assetRoot === assetRootArg ? undefined : assetRoot })) return;
  console.error(
    "acm edit: warning: could not update Recent Documents; the editor remains available.",
  );
};

/** ACM_ASSET_ROOT names another folder than the running ACM was started with. */
const otherImageFolder = async () => {
  const home = assetRootArg && (await runningHome());
  return !!home && home.assetRoot !== assetRootArg;
};

try {
  if (invocation.reviewSkill) {
    const skill = findUserReviewSkill();
    if (!skill) {
      console.log(NO_REVIEW_PREFERENCES);
      process.exit(0);
    }
    invocation.file = skill;
  }
  if (invocation.file) {
    const target = prepareDocumentTarget(invocation.file, process.cwd(), "open-or-create");
    if (!target.ok) {
      console.error(`acm edit: ${target.message}`);
      process.exit(2);
    }
    const served = await servedOwnerOf(target.path);
    if (served) {
      console.error(servedDocumentMessage("acm edit", target.path, served.port));
      process.exit(2);
    }
    // --notify / --wait (#31): stdout is for wake lines only, so the rest goes to stderr.
    // An agent gets --notify without asking for it (listenByDefault), so say why.
    const say = invocation.listen ? console.error : console.log;
    const defaultLine = invocation.listenByDefault
      ? "\n  listening: wake lines on stdout, the default when an agent runs acm edit (--no-notify turns it off)"
      : "";
    const home = separate ? undefined : await runningHome();
    if (home && !(await otherImageFolder())) {
      const { url, port, wasOpen } = await openInHome(home, target.path);
      if (target.created) say(`Created new document: ${target.path}`);
      say(`\n  ACM ready → ${url}\n  editing: ${target.path}${defaultLine}\n`);
      // An agent coming to a document that is open leaves the person's page as it is.
      if (invocation.open && !(invocation.listen && wasOpen)) openBrowser(url);
      if (!invocation.listen) process.exit(0);
      process.exit(await listenToEditor(port, invocation.listen === "wait", undefined, () => findAgain(target.path)));
    }
    if (invocation.listen) {
      // Attach to an editor already open on this document, so the person's clicks in
      // that page reach the agent; --wait starts one that outlives it if none is open.
      let editor = await findEditorFor(target.path);
      if (!editor && invocation.listen === "wait") {
        const editArgs = [
          ...(invocation.open ? [] : ["--no-open"]),
          ...(invocation.port !== undefined ? ["--port", String(invocation.port)] : []),
          ...(invocation.assetRoot ? ["--asset-root", invocation.assetRoot] : []),
          ...(invocation.allowHosts ?? []).flatMap((host) => ["--allow-host", host]),
        ];
        editor = await startDetachedEditor(target.path, editArgs);
      }
      if (editor) {
        say(`\n  ACM listening to the editor at http://localhost:${editor.port}\n  editing: ${target.path}${defaultLine}\n`);
        process.exit(await listenToEditor(editor.port, invocation.listen === "wait"));
      }
    }
    const acm = startOnFreePort(preferredPort, (port) =>
      startServer({
        docPath: target.path,
        port,
        assetRoot: assetRootArg,
        allowedHosts,
        ...assets,
        ...(invocation.listen === "notify"
          ? { onWakeLine: (line: string) => process.stdout.write(`${line}\n`), wakeName: agentAuthor(), log: console.error }
          : {}),
      }),
    );
    await rememberRecentDocument(target.path);
    const url = `http://localhost:${acm.port}`;
    if (target.created) say(`Created new document: ${target.path}`);
    say(`\n  ACM ready → ${url}\n  editing: ${target.path}${remoteLine}${defaultLine}\n`);
    if (invocation.open) openBrowser(url);
  } else if (!separate && !(await otherImageFolder())) {
    let home = await runningHome();
    let replaced: typeof home;
    if (home && isNewer(ACM_VERSION, home.version)) {
      console.log(`Replacing the running ACM ${home.version} with ${ACM_VERSION}.`);
      await stopHome(home);
      replaced = home;
      home = undefined;
    }
    home ??= await startHome(assetRootArg ?? replaced?.assetRoot);
    const url = `http://localhost:${home.port}`;
    console.log(`\n  ACM ready → ${url}\n  It stays running in the background; acm stop ends it.\n`);
    if (invocation.open) openBrowser(url);
    process.exit(0);
  } else {
    let launcher: ReturnType<typeof startLauncherServer>;
    let lastPort = 0; // each document opened stays up, so the next one looks for a port above it
    // The shared list of editors is written a moment after one starts, so this page keeps its own.
    const opened = new Map<string, ReturnType<typeof startServer>>();
    const started: ReturnType<typeof startServer>[] = []; // also one whose link leads to another file now
    const roots = new Map<string, string | undefined>(); // the image folder each was given
    const opening = new Set<Promise<number>>();
    let ending = false;
    launcher = startOnFreePort(preferredPort, (port) =>
      startLauncherServer({
        port,
        cwd: process.cwd(),
        ...assets,
        openDocument: (documentPath, assetRoot) => {
          const port = openHere(documentPath, assetRoot).finally(() => opening.delete(port));
          opening.add(port);
          return port;
        },
      }),
    );
    async function openHere(documentPath: string, assetRoot = assetRootArg): Promise<number> {
      const served = await servedOwnerOf(documentPath);
      if (served) throw new Error(servedDocumentMessage("acm edit", documentPath, served.port));
      const file = realpathSync(documentPath);
      const mine = opened.get(file);
      const still = mine && existsSync(mine.docPath) && realpathSync(mine.docPath) === file; // a link can be pointed elsewhere
      const editor = still ? { port: mine.port, doc: mine.docPath, assetRoot: roots.get(file) } : await findEditorFor(documentPath);
      if (editor) {
        await rememberRecentDocument(editor.doc, editor.assetRoot); // the name its pages know it by
        return editor.port; // one editor per document
      }
      lastPort ||= launcher.port;
      const documentStartPort = lastPort < 65_535 ? lastPort + 1 : 0;
      if (ending) throw new Error("this ACM is closing; try again in a moment");
      const acm = startOnFreePort(documentStartPort, (documentPort) =>
        startServer({ docPath: documentPath, port: documentPort, assetRoot, allowedHosts, ...assets }),
      );
      lastPort = acm.port;
      opened.set(file, acm);
      started.push(acm);
      roots.set(file, assetRoot);
      await rememberRecentDocument(documentPath, assetRoot);
      return acm.port;
    }
    if (inBackground && !(await becomeHome({ port: launcher.port, version: ACM_VERSION, assetRoot: assetRootArg }))) process.exit(0); // another started first
    if (inBackground) {
      process.on("SIGTERM", async () => {
        ending = true;
        await Promise.allSettled(opening);
        await Promise.all(started.map((acm) => acm.finishWrites()));
        process.exit(0);
      });
    }
    const url = `http://localhost:${launcher.port}`;
    console.log(`\n  ACM launcher → ${url}\n  folder: ${launcher.cwd}${remoteLine}\n`);
    if (invocation.open) openBrowser(url);
  }
} catch (error) {
  console.error(`acm edit: ${(error as Error).message}`);
  process.exit(1);
}
