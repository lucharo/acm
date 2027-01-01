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
import { projectDocumentPaths } from "./projects";
import { listRecentDocuments } from "./recent";

/** Serve a document, or find the editor that already has it: the server's port. `assetRoot`
 *  is the image folder of the editor it had before, if that was given one. */
export type OpenDocument = (path: string, assetRoot?: string) => Promise<number>;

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

export function createFrontDoor(openDocument: OpenDocument) {
  const known = new Map<string, string>(); // id → path
  const named = new Map<string, string>(); // id → the path its pages were given
  const assetRoots = new Map<string, string | undefined>(); // id → the image folder its editor was given
  const opening = new Map<string, Promise<number>>();

  /** One request opens a document; others for it meanwhile wait for the same answer. */
  function openOnce(path: string, assetRoot?: string): Promise<number> {
    const file = realPath(path);
    const already = opening.get(file);
    if (already) return already;
    const started = openDocument(path, assetRoot).finally(() => opening.delete(file));
    opening.set(file, started);
    return started;
  }

  /** The document an address names, if it is one ACM knows: open, recent or in a project.
   *  An address never opens a file ACM has not been given. */
  async function pathOf(id: string): Promise<string | undefined> {
    const seen = known.get(id);
    if (seen) return seen;
    const [live, recent] = await Promise.all([liveInstances(), listRecentDocuments(Number.POSITIVE_INFINITY)]);
    const paths = [...live.map((entry) => entry.doc), ...recent.map((document) => document.path), ...(await projectDocumentPaths())];
    const path = paths.find((candidate) => documentId(candidate) === id);
    if (path) known.set(id, path);
    return path;
  }

  /** The port that has the document now. The list of running editors is read each time: a
   *  port can pass to another document when its editor ends. */
  async function editorOf(id: string, path: string): Promise<{ port: number; doc: string }> {
    const file = realPath(path);
    const editors = (await liveInstances()).filter(
      (entry) => !entry.auxiliary && !entry.proxied && realPath(entry.doc) === file,
    );
    const editor = editors.find((entry) => entry.pid === process.pid) ?? editors[0];
    if (!editor) return { port: await openOnce(path, assetRoots.get(id)), doc: path };
    known.set(id, editor.doc);
    assetRoots.set(id, editor.assetRoot);
    return editor;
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

  /** A page refuses a document that comes back under another path, as the same file does when
   *  an editor that opened it by a link takes over. So a page keeps the path it was given. */
  async function keepingPath(answer: Response, rest: string, doc: string, name: string): Promise<Response> {
    if (doc === name || rest !== "/api/doc" || !answer.headers.get("content-type")?.includes("json")) return answer;
    const body = (await answer.json()) as { path?: string };
    return Response.json(body.path === doc ? { ...body, path: name } : body, { status: answer.status });
  }
  function toEditorPath(body: ArrayBuffer | undefined, doc: string, name: string): ArrayBuffer | undefined {
    if (!body || doc === name) return body;
    try {
      const sent = JSON.parse(new TextDecoder().decode(body));
      if (sent?.documentPath !== name) return body;
      return new TextEncoder().encode(JSON.stringify({ ...sent, documentPath: doc })).buffer as ArrayBuffer;
    } catch {
      return body; // an image
    }
  }

  return {
    /** Open a document and say where it is shown. */
    async open(path: string): Promise<string> {
      await openOnce(path);
      const id = documentId(path);
      known.set(id, path);
      return `/d/${id}/`;
    },

    async pass(req: Request, server: Bun.Server<Relay>): Promise<Response | undefined> {
      const url = new URL(req.url);
      const [, id, rest] = url.pathname.match(/^\/d\/([^/]+)(\/.*)?$/) ?? [];
      const path = id && (await pathOf(id));
      if (!path || !existsSync(path)) {
        return new Response("ACM has no document at this address. It may have been moved or renamed.", { status: 404 });
      }
      if (!rest) return Response.redirect(`/d/${id}/${url.search}`, 302);
      let { port, doc } = await editorOf(id, path);
      const name = named.get(id) ?? doc;
      named.set(id, name);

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
        return keepingPath(await forward(req, port, `${rest}${url.search}`, toEditorPath(body, doc, name)), rest, doc, name);
      };
      try {
        return await send();
      } catch (error) {
        if (!isConnectionRefused(error)) return new Response("The editor did not answer.", { status: 502 });
        doc = known.get(id) ?? path;
        port = await openOnce(doc, assetRoots.get(id)); // listed as running, but gone: nothing was sent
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
