import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import App, { SessionError } from "./App";
import { at } from "./client/address";
import { fetchAcmSession, isolateBrowserStateForUser } from "./client/session";
import "katex/dist/katex.min.css";
import "./index.css";
import "./host/host.css";
import { applyHost, isHosted } from "./host/host";

applyHost(document.documentElement);

// No StrictMode: the editor + WebSocket are imperative resources whose
// double-mount under StrictMode causes connect/destroy churn with no benefit
// for a single-user local app.

// Mount EXACTLY ONE React root, even if this entry is evaluated more than once
// against the same live #root (a re-injected/duplicated module script, certain dev
// HMR entry re-runs). A second createRoot() on a container that already has one
// mounts a SECOND App on top of the first — each with its own WebSocket and its
// own word-count + "Saved" badge — so the status bar shows several stacked counts
// and save timestamps that diverge as each instance saves independently. Stashing
// the root on the container makes any re-evaluation reuse it instead of stacking.
const container = document.getElementById("root")!;
type RootHost = HTMLElement & { _acmRoot?: Root };
const host = container as RootHost;
const root = host._acmRoot ?? (host._acmRoot = createRoot(container));

// Behind an identity-aware proxy, settle whose browser cache this is before any
// hook reads it (see isolateBrowserStateForUser). A failed fetch leaves App to
// report the session error as before.
// App's settings hooks read and upload that cache as soon as they mount, so a
// session that cannot be read shows the error without mounting them.
async function start() {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const session = await fetchAcmSession();
      if (session.mode === "document" && session.identity) {
        isolateBrowserStateForUser(localStorage, session.identity.email);
      }
      root.render(<App initialSession={session} />);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((done) => setTimeout(done, 500 * (attempt + 1)));
    }
  }
  root.render(<SessionError message={(lastError as Error).message} />);
}
void start();

// The home page shows a document with its project beside it. That list has a root of its
// own, so nothing in it renders when a key is pressed in the editor. Another program's window has
// its own way from one document to the next, and no way back from the home page.
if (!isHosted && at("/") !== "/" && !document.getElementById("side")) {
  const side = document.createElement("div");
  side.id = "side";
  container.before(side);
  document.body.classList.add("with-side");
  void import("./side/SideList").then(({ default: SideList }) => {
    createRoot(side).render(<SideList id={at("/").split("/")[2]} />);
  });
}
