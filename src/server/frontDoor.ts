// ── One address for every document ────────────────────────────────────────────
// Each document has its own server, on its own port, in whichever process opened it: that
// is what agents and the `acm` verbs talk to. The home page shows them all at one address,
// `/d/<id>/`, and passes each request on to the server that has the document. When that
// server has gone (an agent's `acm edit` ended), the home page opens the document itself,
// so the page someone is writing in reconnects and carries on.

import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { isConnectionRefused, liveInstances } from "./instances";
import { projectPaths } from "./projects";
import { listRecentDocuments } from "./recent";

/** Serve a document, or find the editor that already has it: the server's port. `last`
 *  is the editor it had before, to go on as that did: with no `assetRoot` it had the default
 *  image folder, whatever this ACM was given. Without `last`, this ACM's own folder is used. */
export type OpenDocument = (path: string, last?: LastEditor) => Promise<number>;

export interface LastEditor {
  assetRoot?: string;
}

interface Relay {
  upstream: WebSocket;
  /** What the server said before the page was listening. */
  early: string[];
}

function realPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** `second-draft-3f9a2c1b`: the file's name, to be read, and a hash of its path, to tell it
 *  from others. The same file has the same id tomorrow, so an address can be kept. */
export function documentId(path: string): string {
  const name = basename(path)
    .replace(/\.(md|markdown)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = new Bun.CryptoHasher("sha256").update(realPath(path)).digest("hex").slice(0, 8);
  return name ? `${name}-${hash}` : hash;
}

/** Whether two addresses are of one file, whatever name each reaches it by. */
export const sameDocument = (one: string, other: string) => one.slice(-8) === other.slice(-8);

export function createFrontDoor(openDocument: OpenDocument) {
  const known = new Map<string, string>(); // id → path
  const lastEditors = new Map<string, LastEditor & { seen: string }>(); // id → its editor, when last seen
  const opening = new Map<string, Promise<number>>();

  /** One request opens a document; others for it meanwhile wait for the same answer. */
  function openOnce(path: string, last?: LastEditor): Promise<number> {
    const file = realPath(path);
    const already = opening.get(file);
    if (already) return already;
    const started = openDocument(path, last).finally(() => opening.delete(file));
    opening.set(file, started);
    return started;
  }

  /** The document an address names, if it is one ACM knows: open, recent or in a project.
   *  An address never opens a file ACM has not been given. */
  async function pathOf(id: string): Promise<string | undefined> {
    const seen = known.get(id);
    if (seen) return seen;
    const [live, recent, projects] = await Promise.all([
      liveInstances(),
      listRecentDocuments(Number.POSITIVE_INFINITY),
      projectPaths(),
    ]);
    const paths = [
      ...live.map((entry) => entry.doc),
      ...recent.map((document) => document.path),
      ...projects.flatMap((project) => project.paths),
    ];
    const path = paths.find((candidate) => sameDocument(documentId(candidate), id));
    if (path) known.set(id, path);
    return path;
  }

  /** The last editor a document had: one seen here, or one that only left its record,
   *  whichever was later. */
  async function lastEditorOf(id: string): Promise<LastEditor | undefined> {
    const here = lastEditors.get(id);
    const kept = (await listRecentDocuments(Number.POSITIVE_INFINITY)).find((document) => sameDocument(documentId(document.path), id));
    return here && !(kept && kept.openedAt > here.seen) ? here : kept;
  }

  /** The name a file's last editor had it by. */
  async function lastNameOf(path: string): Promise<string> {
    const file = realPath(path);
    return (await listRecentDocuments(Number.POSITIVE_INFINITY)).find((document) => realPath(document.path) === file)?.path ?? path;
  }

  function remember(id: string, editor: { doc: string; assetRoot?: string }) {
    known.set(id, editor.doc);
    lastEditors.set(id, { assetRoot: editor.assetRoot, seen: new Date().toISOString() });
  }

  async function editorOf(path: string) {
    const file = realPath(path);
    const editors = (await liveInstances()).filter((entry) => !entry.auxiliary && !entry.proxied && realPath(entry.doc) === file);
    return editors.find((entry) => entry.pid === process.pid) ?? editors[0];
  }

  /** The port that has the document now. The list of running editors is read each time: a
   *  port can pass to another document when its editor ends. The path that editor uses is
   *  kept, since a page refuses a document that comes back under another one. So a page
   *  whose file comes back by a link to it says so and keeps its edits until it is
   *  reloaded: images and the link itself can lead elsewhere from there. */
  async function portOf(id: string, path: string): Promise<number> {
    const editor = await editorOf(path);
    if (!editor) return openOnce(path, await lastEditorOf(id));
    remember(id, editor);
    return editor.port;
  }

  async function forward(req: Request, port: number, rest: string, body: ArrayBuffer | undefined): Promise<Response> {
    const headers = new Headers(req.headers);
    for (const name of ["host", "origin", "connection"]) headers.delete(name); // checked at this door
    const answer = await fetch(`http://127.0.0.1:${port}${rest}`, {
      method: req.method,
      headers,
      body,
      redirect: "manual",
      signal: req.signal,
    });
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
  }

  return {
    /** Open a document, and say where it is shown and which port has it. `again`: an agent
     *  asks for one whose editor has gone, so it goes on as it was, by the name its pages know. */
    async open(path: string, again = false): Promise<{ url: string; port: number; wasOpen: boolean }> {
      const editor = await editorOf(path);
      const id = documentId(path);
      const last = await lastEditorOf(id);
      const name = again ? await lastNameOf(path) : path;
      // Opened anew, the default of an earlier editor gives way to what this ACM was given.
      const port = await openOnce(name, again || last?.assetRoot ? last : undefined);
      remember(id, editor ?? { doc: name, ...(await lastEditorOf(id)) });
      return { url: `/d/${id}/`, port, wasOpen: !!editor };
    },

    async pass(req: Request, server: Bun.Server<Relay>): Promise<Response | undefined> {
      const url = new URL(req.url);
      const [, id, rest] = url.pathname.match(/^\/d\/([^/]+)(\/.*)?$/) ?? [];
      const path = id && (await pathOf(id));
      if (!path || !existsSync(path)) {
        return new Response("ACM has no document at this address. It may have been moved or renamed.", { status: 404 });
      }
      if (!rest) return Response.redirect(`/d/${id}/${url.search}`, 302);
      let port = await portOf(id, path);

      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const send = async () => {
        if (rest === "/ws") {
          await answersHere(port); // a refused connection here opens the document below
          const relay = await listenTo(port);
          if (server.upgrade(req, { data: relay })) return undefined;
          relay.upstream.close();
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        if (rest === "/" && !(await answersHere(port))) return Response.redirect(`http://localhost:${port}/`, 302);
        server.timeout(req, 0); // the document's own server sets the limits: an agent's event stream is quiet for long
        return forward(req, port, `${rest}${url.search}`, body);
      };
      try {
        return await send();
      } catch (error) {
        if (!isConnectionRefused(error)) return new Response("The editor did not answer.", { status: 502 });
        port = await openOnce(known.get(id) ?? path, await lastEditorOf(id)); // listed as running, but gone: nothing was sent
        return send();
      }
    },

    websocket: {
      data: {} as Relay,
      open(ws: ServerWebSocket<Relay>) {
        const { upstream, early } = ws.data;
        for (const message of early) ws.send(message);
        upstream.onmessage = (event) => ws.send(event.data as string);
        upstream.onclose = () => ws.close(); // the page reconnects, and `pass` finds the new server
        if (upstream.readyState !== WebSocket.OPEN) ws.close();
      },
      message() {
        // Pages only listen; what they write goes over HTTP.
      },
      close(ws: ServerWebSocket<Relay>) {
        ws.data.upstream.close();
      },
    } satisfies WebSocketHandler<Relay>,
  };
}

/** Listen to a document's server. Settles once it is listening: the page reads the document
 *  as soon as its own connection opens, and must miss nothing written after that. */
function listenTo(port: number): Promise<Relay> {
  const upstream = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const early: string[] = [];
  upstream.onmessage = (event) => early.push(event.data as string);
  return new Promise((resolve, reject) => {
    upstream.onopen = () => resolve({ upstream, early });
    upstream.onclose = () => reject(new Error("the editor closed the connection"));
  });
}

/** Whether a server's page works at `/d/<id>/`. One from before ACM had such addresses asks
 *  for everything at `/`, so it is shown at its own port. */
async function answersHere(port: number): Promise<boolean> {
  const session = (await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()) as { version?: string };
  return session.version !== undefined;
}
