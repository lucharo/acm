import { parseProject, type ProjectCommand } from "./project";

export interface EditInvocation {
  kind: "edit";
  file?: string;
  /** `acm skill`: open the user's review preferences. */
  reviewSkill?: boolean;
  port?: number;
  /** Folder relative images may reach (default: the doc's git repo, else its folder). */
  assetRoot?: string;
  /** Remote host names to accept besides loopback (repeatable --allow-host). */
  allowHosts?: string[];
  open: boolean;
  /** #31: --notify prints a line per wake while the editor runs; --wait exits on the first. */
  listen?: "notify" | "wait";
  /** `listen` came from the default (an agent launched acm, or ACM_NOTIFY=1), not a flag. */
  listenByDefault?: true;
}

type Env = Record<string, string | undefined>;

/** The variables a coding agent sets in the shells it runs commands in. Each is confirmed
 *  in the harness itself, not guessed:
 *  - Pi: `PI_CODING_AGENT=true`, set by its CLI and RPC entry points;
 *  - Claude Code: `CLAUDECODE=1`, exported to its shell;
 *  - Codex: `CODEX_THREAD_ID`, injected into every command it runs
 *    (openai/codex `codex-rs/protocol/src/shell_environment.rs`). */
export const AGENT_ENV_MARKERS = ["PI_CODING_AGENT", "CLAUDECODE", "CODEX_THREAD_ID"] as const;

const isSet = (value: string | undefined) => {
  const trimmed = value?.trim();
  return !!trimmed && trimmed !== "0";
};

/** Whether `acm edit <file.md>` listens (as --notify) when no listen flag was passed:
 *  ACM_NOTIFY=0 turns it off and any other ACM_NOTIFY turns it on, for anyone; with
 *  ACM_NOTIFY unset, it listens when an agent launched it (AGENT_ENV_MARKERS). */
export function listensByDefault(env: Env): boolean {
  const notify = env.ACM_NOTIFY?.trim();
  if (notify) return notify !== "0";
  return runByAgent(env);
}

const runByAgent = (env: Env) => AGENT_ENV_MARKERS.some((name) => isSet(env[name]));

/** Whether an explicit --notify or --wait is allowed: only an agent can act on the lines
 *  they print. In a person's terminal the editor would say an agent listens when none does.
 *  ACM_NOTIFY=1 vouches for a harness AGENT_ENV_MARKERS does not know. */
const mayListen = (env: Env) => runByAgent(env) || isSet(env.ACM_NOTIFY);

/** `acm serve <file.md>` (ADR-0007): one document behind an identity-aware proxy. */
export interface ServeInvocation {
  kind: "serve";
  file: string;
  /** Port to listen on (default: $PORT, else 8080). */
  port?: number;
  /** Address to bind (default 0.0.0.0). */
  bind?: string;
  /** Which proxy signs people in. */
  auth: "cloudflare" | "iap" | "header";
  /** cloudflare: the <team> of <team>.cloudflareaccess.com. */
  team?: string;
  /** cloudflare: the Access application's AUD tag; iap: /projects/<n>/locations/<r>/services/<s>. */
  audience?: string;
  /** header: the header holding the signed-in user's address. */
  userHeader?: string;
  /** cloudflare: a name for each agent's service token, Client ID → name. */
  agents?: [string, string][];
  allowHosts?: string[];
  assetRoot?: string;
}

export type Invocation =
  | { kind: "overview" }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "stop" }
  | { kind: "agent"; verb: string; args: string[] }
  | { kind: "verb-help"; text: string }
  | { kind: "project"; command: ProjectCommand }
  | EditInvocation
  | ServeInvocation
  | { kind: "error"; message: string };

export const OVERVIEW_TEXT = `ACM — Agent CriticMarkup

A local editor where people and agents review one Markdown document together.
The Markdown file stays the source of truth.

Start editing:
  acm edit                 Open your projects and recent files
  acm edit essay.md        Open or create an explicitly named document

Review from the shell:
  acm threads              List open discussions and suggestions
  acm --help               Show every command and option
  acm --version            Print the installed version`;

export const HELP_TEXT = `acm — Agent CriticMarkup editor

Usage:
  acm                         Explain ACM and list the main commands
  acm edit                    Open the home page: your projects and recent files.
                              ACM stays running in the background, and documents
                              open in it from then on
  acm edit <file.md>          Open the file, creating it if missing
  acm stop                    Stop the ACM in the background
  acm skill                   Open your acm-user-preferences skill
  acm project                 List your projects
  acm project new <name>      Start a project: a folder of documents, sources and
                              notes, in ~/Documents/writing unless --folder names
                              one (yours or new); --about "<what it is>"
  acm project show <name>     What a project holds; --json for agents
  acm project add <name> <file.md>...
                              Put documents that live elsewhere in a project
  acm project remove <name> [<file.md>...]
                              Take documents out, or forget the project; no file
                              is moved or deleted
  acm serve <file.md> --auth cloudflare|iap|header ...
                              Serve one document to the people (and agents) a
                              sign-in proxy lets in, such as Cloudflare Access in
                              front of a tunnel from your laptop; each comment is
                              signed with the proxy's verified user
  acm edit <file.md> --notify Also print one stdout line each time the person hands
                              the agent work (Send to agent, or each comment and edit
                              request when they turn on Notify agent on each comment);
                              attaches to an editor already open on the file.
                              The default when an agent runs acm edit <file.md>;
                              refused, like --wait, when no agent runs it
  acm edit <file.md> --wait   Exit with the first such line (at once if work is
                              already pending); the editor keeps running

Agent verbs (doc resolution: --doc <file.md> > $ACM_DOC > the doc open in the
running ACM editor; snapshot before every write):
  acm threads [--your-turn] [--json]
                                    List threads: #id, anchor, authors, count, flags;
                                    --json has each whole conversation
  acm status working ["<what>"]     Say on the open page that you are still at it
  acm status ready                  Say there that it is the person's turn
  acm guide "<phrase>" "<what is wanted>" […]
                                    Put threads in the order to take them: the page offers
                                     to go through them one by one. No words: where
                                     it stands; --clear: none
  acm threads --resolved [words…]   Past threads in full, newest first; words search
                                     the text, comments, names and dates
  acm comment "<span>" "<text>"     New comment anchored on the unique prose <span>
  acm reply "<phrase>" "<text>"     Reply to the thread matching <phrase> (= comment -r)
  acm suggest "<span>" "<new>"      Anchor a SUGGEST: on the unique prose <span>
  acm suggest --after "<span>" "<text>"
                                    Suggest adding text after <span>; start it with
                                    one line break for a new line, two for a paragraph
  acm suggest --edit "<phrase>" "<new>"
                                    Reword your pending suggestion matching <phrase>
  acm suggest --direct "<span>" "<new>"
                                    Change the text at once (only what they agreed to)
  acm accept "<phrase>"             Accept the suggestion matching <phrase>
  acm reject "<phrase>"             Reject it (keep the original span)
  acm resolve "<phrase>"            Strip the thread matching <phrase>
  acm reply --batch <round.json>    A whole round in one write, or none of it:
                                    [["reply","<phrase>","<text>"],["resolve","…"],…]
  acm wrap [width]                  Hard-wrap prose (default 88); markup-safe
  acm heal                          Repair markup that renders raw; snapshot-first
  acm heal --check [--json]         List the markup problems; writes nothing
  acm import <Google Docs URL|file.docx> [out.md]
                                     Google Docs/Word → CriticMarkup, including comments
  acm spell [list] [--json]         List flagged words: count, suggestions, line
  acm spell add <word…>             Keep words in your personal dictionary
  acm spell ignore <word…>          Stop flagging words in THIS doc only
  acm spell replace "<w>" "<fix>"   Fix every flagged <w> in the doc (case-preserving)
  acm spell suggest [word…]         One SUGGEST[g:spelling] card per flagged word
  acm history [n]                   The doc's version history (auto-recorded)
  acm decisions [n] [--json]        Every accept, reject, resolve and delete, with what was said
  acm restore <sha>                 Restore a history version (snapshots first)
    (verbs take --doc <file>, --author <name>; matching fails safe on ambiguity;
     a <phrase> can be a thread's "#id")

Edit options:
  --port <n>         Run a separate ACM in this terminal, on this port (the next free
                     one if busy). --allow-host and --asset-root also run a separate one
  --allow-host <name> Also accept this remote host, e.g. a Tailscale name (repeatable;
                     default: ACM_ALLOWED_HOSTS, else this Mac's Tailscale name if up)
  --asset-root <dir> Folder images may load from (default: the doc's git repo, else its folder)
  --no-open          Don't auto-open the browser (also ACM_NO_OPEN=1; a set $BROWSER is the opener)
  --no-notify        Don't listen, even when an agent runs acm edit (also ACM_NOTIFY=0;
                     ACM_NOTIFY=1 listens whoever runs it)

Serve options (acm serve; see the docs: Serving behind a proxy):
  --auth cloudflare --team <team> --audience <aud-tag>
                     Cloudflare Access (any sign-in it offers: Google, GitHub, email
                     code); checks its signed header. --agent <client-id>=<name>
                     names an agent's service token (repeatable)
  --auth iap --audience </projects/<n>/locations/<region>/services/<name>>
                     Google Cloud IAP; checks its signed header
  --auth header --user-header <name> --allow-host <host>
                     Trust a header the proxy sets (oauth2-proxy and the like); only
                     when ACM's port is reachable through the proxy alone
  --port <n>         Port to listen on (default: $PORT, else 8080)
  --bind <address>   Address to listen on (default 0.0.0.0; 127.0.0.1 beside a tunnel)
  --allow-host <name> Accept only these Host names (required with header;
                     otherwise default: any the proxy forwards)
  -h, --help         Show this help
  -v, --version      Print the installed version`;

const VERB_OPTIONS = `Options:
  --doc <file.md>    The document (else $ACM_DOC, else the doc open in the running ACM editor)
  --author <name>    Who the comment or decision is from (default: $ACM_AUTHOR, else claude)
  --group <id>       comment, suggest: tag a set; reply, accept, reject: the whole set
  --json             threads, spell list, decisions, heal --check: machine-readable output
  --                 End of options: text after it may start with --
  (--doc, --author and --group also take --flag=value; every write snapshots the doc first)`;

/** \`acm <verb> --help\` (#117): the verb's lines from HELP_TEXT, then the options
 *  the verbs share. One source of truth, so the two helps can't drift. */
export function verbHelp(verb: string): string {
  const lines = HELP_TEXT.split("\n");
  const usage: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!new RegExp(`^  acm ${verb}( |$)`).test(lines[i])) continue;
    usage.push(lines[i]);
    while (i + 1 < lines.length && /^ {6,}\S/.test(lines[i + 1]) && !/^\s+acm /.test(lines[i + 1])) usage.push(lines[++i]);
  }
  if (usage.length === 0) return HELP_TEXT; // e.g. the deprecated `apply`
  // project and stop work on no document.
  // import writes a new file of its own (positional out.md): no --doc, no snapshot.
  if (["import", "project", "stop"].includes(verb)) return `Usage:\n${usage.join("\n")}`;
  return `Usage:\n${usage.join("\n")}\n\n${VERB_OPTIONS}`;
}

/** --help or -h, but not after `--`, where everything is text. */
function asksForHelp(args: string[]): boolean {
  const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  return options.includes("--help") || options.includes("-h");
}

export function parseInvocation(
  argv: string[],
  isAgentVerb: (value?: string) => boolean,
  env: Env = {},
): Invocation {
  const first = argv[0];
  if (first === undefined) return { kind: "overview" };
  if (first === "-h" || first === "--help") return { kind: "help" };
  if (first === "-v" || first === "--version") return { kind: "version" };
  if (isAgentVerb(first)) {
    const args = argv.slice(1);
    if (asksForHelp(args)) return { kind: "verb-help", text: verbHelp(first) };
    return { kind: "agent", verb: first, args };
  }
  if (first === "stop") {
    if (asksForHelp(argv.slice(1))) return { kind: "verb-help", text: verbHelp(first) };
    if (argv.length > 1) return { kind: "error", message: "acm stop: takes no options" };
    return { kind: "stop" };
  }
  if (first === "serve") return parseServe(argv.slice(1));
  if (first === "project") {
    const args = argv.slice(1);
    if (asksForHelp(args)) return { kind: "verb-help", text: verbHelp(first) };
    const command = parseProject(args);
    if ("error" in command) return { kind: "error", message: `acm project: ${command.error}` };
    return { kind: "project", command };
  }
  if (first !== "edit" && first !== "skill") {
    if (!first.startsWith("-")) {
      return {
        kind: "error",
        message: `acm: unknown command or bare document path: ${first}\nUse: acm edit ${first}`,
      };
    }
    return {
      kind: "error",
      message: `acm: edit options require the edit command\nUse: acm edit [file.md] ${argv.join(" ")}`,
    };
  }

  const edit: EditInvocation = { kind: "edit", open: true };
  if (first === "skill") edit.reviewSkill = true;
  let noNotify = false;
  for (let index = 1; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "-h" || value === "--help") return { kind: "help" };
    if (value === "-v" || value === "--version") return { kind: "version" };
    if (value === "--no-open") {
      edit.open = false;
      continue;
    }
    if (value === "--notify" || value === "--wait") {
      const mode = value === "--notify" ? "notify" : "wait";
      if (edit.listen && edit.listen !== mode) {
        return { kind: "error", message: "acm edit: use --notify or --wait, not both" };
      }
      edit.listen = mode;
      continue;
    }
    if (value === "--no-notify") {
      noNotify = true;
      continue;
    }
    if (value === "--port") {
      const raw = argv[index + 1];
      const port = Number(raw);
      if (raw === undefined || !Number.isInteger(port) || port < 0 || port > 65_535) {
        return { kind: "error", message: "acm edit: --port requires an integer from 0 to 65535" };
      }
      edit.port = port;
      index += 1;
      continue;
    }
    if (value === "--allow-host") {
      const raw = argv[index + 1];
      if (raw === undefined || raw.startsWith("-")) {
        return { kind: "error", message: "acm edit: --allow-host requires a host name" };
      }
      edit.allowHosts = [...(edit.allowHosts ?? []), raw];
      index += 1;
      continue;
    }
    if (value === "--asset-root") {
      const raw = argv[index + 1];
      if (raw === undefined || raw.startsWith("-")) {
        return { kind: "error", message: "acm edit: --asset-root requires a folder" };
      }
      edit.assetRoot = raw;
      index += 1;
      continue;
    }
    if (value.startsWith("-")) {
      return { kind: "error", message: `acm edit: unknown option ${value}` };
    }
    if (edit.reviewSkill) {
      return { kind: "error", message: "acm skill: takes no document; it opens your review preferences" };
    }
    if (edit.file !== undefined) {
      return { kind: "error", message: "acm edit: pass one Markdown document at a time" };
    }
    edit.file = value;
  }
  if (noNotify && edit.listen) {
    return { kind: "error", message: `acm edit: use --${edit.listen} or --no-notify, not both` };
  }
  // An agent that opens a document listens by default; the launcher and `acm skill` never do.
  if (!edit.listen && !noNotify && edit.file !== undefined && !edit.reviewSkill && listensByDefault(env)) {
    edit.listen = "notify";
    edit.listenByDefault = true;
  }
  if (edit.listen && (edit.reviewSkill || edit.file === undefined)) {
    const verb = edit.reviewSkill ? "skill" : "edit";
    return {
      kind: "error",
      message: `acm ${verb}: --${edit.listen} needs a document: acm edit <file.md> --${edit.listen}`,
    };
  }
  if (edit.listen && !mayListen(env)) {
    return {
      kind: "error",
      message:
        `acm edit: --${edit.listen} is for an agent, and no agent is running this command. ` +
        `Run it without --${edit.listen}, or ask your agent to open the document. ` +
        "If an agent ACM does not recognise is running it, set ACM_NOTIFY=1",
    };
  }
  return edit;
}

function parseServe(argv: string[]): ServeInvocation | { kind: "help" } | { kind: "error"; message: string } {
  const serve: Partial<ServeInvocation> & { kind: "serve" } = { kind: "serve" };
  const fail = (message: string) => ({ kind: "error" as const, message: `acm serve: ${message}` });
  const takes: Record<string, string> = {
    "--auth": "cloudflare, iap or header",
    "--team": "a Cloudflare team name",
    "--audience": "an audience",
    "--user-header": "a header name",
    "--agent": "<client-id>=<name>",
    "--port": "an integer from 0 to 65535",
    "--bind": "an address",
    "--allow-host": "a host name",
    "--asset-root": "a folder",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "-h" || flag === "--help") return { kind: "help" };
    if (flag in takes) {
      const raw = argv[index + 1];
      if (raw === undefined || raw.startsWith("-")) return fail(`${flag} requires ${takes[flag]}`);
      index += 1;
      if (flag === "--auth") {
        if (raw !== "cloudflare" && raw !== "iap" && raw !== "header") return fail(`--auth requires ${takes[flag]}`);
        serve.auth = raw;
      } else if (flag === "--port") {
        const port = Number(raw);
        if (!Number.isInteger(port) || port < 0 || port > 65_535) return fail(`--port requires ${takes[flag]}`);
        serve.port = port;
      } else if (flag === "--agent") {
        const at = raw.indexOf("=");
        if (at <= 0 || at === raw.length - 1) return fail(`--agent requires ${takes[flag]}`);
        serve.agents = [...(serve.agents ?? []), [raw.slice(0, at), raw.slice(at + 1)]];
      } else if (flag === "--team") serve.team = raw;
      else if (flag === "--audience") serve.audience = raw;
      else if (flag === "--user-header") serve.userHeader = raw;
      else if (flag === "--bind") serve.bind = raw;
      else if (flag === "--allow-host") serve.allowHosts = [...(serve.allowHosts ?? []), raw];
      else serve.assetRoot = raw;
      continue;
    }
    if (flag.startsWith("-")) return fail(`unknown option ${flag}`);
    if (serve.file !== undefined) return fail("pass one Markdown document");
    serve.file = flag;
  }
  if (serve.file === undefined) return fail("name the document: acm serve <file.md>");
  if (!serve.auth) {
    return fail(
      "say which proxy signs people in: --auth cloudflare, --auth iap or --auth header.\n" +
        "ACM has no login of its own, so it refuses to serve without one.",
    );
  }
  const misplaced = (name: string, ok: boolean) => (!ok ? fail(`${name} does not apply to --auth ${serve.auth}`) : null);
  const wrong =
    misplaced("--team", serve.team === undefined || serve.auth === "cloudflare") ??
    misplaced("--agent", serve.agents === undefined || serve.auth === "cloudflare") ??
    misplaced("--audience", serve.audience === undefined || serve.auth !== "header") ??
    misplaced("--user-header", serve.userHeader === undefined || serve.auth === "header");
  if (wrong) return wrong;
  if (serve.auth === "cloudflare" && (!serve.team || !serve.audience)) {
    return fail("--auth cloudflare needs --team <team> (from <team>.cloudflareaccess.com) and --audience <the app's AUD tag>");
  }
  if (serve.auth === "iap" && !serve.audience) {
    return fail("--auth iap needs --audience /projects/<number>/locations/<region>/services/<name>");
  }
  if (serve.auth === "header" && (!serve.userHeader || !serve.allowHosts?.length)) {
    return fail(
      "--auth header needs --user-header <name> and --allow-host <the name people open>: a plain header is\n" +
        "trusted only for that host, so a page that rebinds its own name to this server cannot send it.",
    );
  }
  return serve as ServeInvocation;
}
