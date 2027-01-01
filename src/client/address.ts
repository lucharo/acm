// The home page shows each document at `/d/<id>/` and passes what is asked for under it on
// to the server that has the document (src/server/frontDoor.ts). That server, asked
// directly, has the document at `/`.

/** Where on this page's own server `path` ("/api/doc") is. */
export function at(path: string): string {
  const mount = typeof location === "undefined" ? null : location.pathname.match(/^\/d\/[^/]+/);
  return `${mount?.[0] ?? ""}${path}`;
}

/** Sent on the window by a link that is about to leave the page: the editor saves at once. */
export const SAVE_NOW = "acm-save-now";
