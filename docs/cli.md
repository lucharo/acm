# CLI reference

Every `acm` command, its options and what it prints. The examples run on a copy of the demo document `seed/docs-demo.md` saved as `morning-walk.md`; the output under each command is real.

??? example "Full `acm --help`"

    ```text
    --8<-- "help.txt"
    ```

## Options shared by the review commands

`threads`, `comment`, `reply`, `suggest`, `accept`, `reject`, `resolve`, `spell`, `heal`, `wrap`, `history`, `restore` and `decisions` take these options (`import` takes none):

| Option | Meaning | Default |
| --- | --- | --- |
| `--doc <file.md>` | The document to work on | `ACM_DOC`, else the live document of the one running editor |
| `--author <name>` | The `@name` written on new comments and suggestions, and the name `acm decisions` records for an accept, reject or resolve | `ACM_AUTHOR`, else `claude` |
| `--group <id>` | Tag a new suggestion or comment with a group id, or act on a whole group (`accept`, `reject`, `spell suggest`) | none |
| `--json` | Machine-readable output (`threads`, `decisions`, `spell`) | off |

Value options take `--doc notes.md` or `--doc=notes.md`. Any other `--word` is refused as an unknown option; put `--` before text that starts with `--`:

```bash
acm suggest -- "--verbose" "--quiet"
```

`acm <command> --help` (or `-h`) prints that command's usage and these options, for example:

??? example "`acm spell --help`"

    ```text
    --8<-- "spell-help.txt"
    ```

How the review commands behave:

- **Matching is by text**, never by id. The quoted argument must match exactly one place, or the command changes nothing, says why and exits 1:

    | Command | The quoted argument matches |
    | --- | --- |
    | `comment`, `suggest` | A span of prose not already inside markup or a code span |
    | `reply`, `resolve` | The text of a comment in the thread |
    | `accept`, `reject` | The proposed wording of a SUGGEST card (a deletion card: its anchor text) |

- **Every write takes a snapshot first**, into `.acm/snapshots/<document>/` beside the document, and prints its path as `backup →`.
- **When the document is live** (an editor has it open), the write goes through that editor and merges with your unsaved typing; otherwise `acm` writes the file directly.
- **After each write** `acm` re-reads the document and prints its comment and SUGGEST-card counts.
- **A write that adds something the editor will flag** still lands and exits 0, but prints a warning on stderr naming each problem's line, thread, anchor and reason (a SUGGEST with no span to apply to, a text that repeats the `@author:` prefix `acm` already writes, markup that renders raw), and its count line ends with `⚠ 1 new SUGGEST won't apply` or `⚠ 1 new markup problem`. Problems the document already had are not reported.

## acm { data-toc-label="acm" }

Prints a short overview.

```text
--8<-- "overview.txt"
```

## acm edit { data-toc-label="edit" }

Opens one document in the editor, creating the file if it is missing. With no file, opens the home page: a row of pages for each [project](#acm-project), then recent files that belong to none. ACM then stays running in the background, and every document opened from the home page, or with `acm edit <file.md>` while it runs, is at the same address, under `/d/`. A document stays open there when the command or the agent that opened it ends. A newer ACM takes the place of an older one the next time you run `acm edit`; open pages reconnect, and so do agents listening from it.

| Option | Meaning | Default |
| --- | --- | --- |
| `<file.md>` | The document to open | none: open the home page |
| `--port <n>` | Run a separate ACM in this terminal, on this port or the next free one, until `Ctrl+C`. `--allow-host` and `--asset-root` also run a separate one, and so does an `ACM_ASSET_ROOT` other than the one ACM was started with | none: use the ACM in the background, at the address it had last (`12000` the first time) |
| `--allow-host <name>` | Also accept requests for this host name, such as the Mac's Tailscale name; repeat for several | `ACM_ALLOWED_HOSTS`, else this Mac's Tailscale name when Tailscale is up |
| `--asset-root <dir>` | The folder images may load from | `ACM_ASSET_ROOT`, else the document's git repository, else its folder |
| `--no-open` | Do not open a browser tab (`ACM_NO_OPEN=1` does the same; a set `$BROWSER` is used as the opener) | open one |
| `--notify` | Also print one stdout line each time you hand the agent work, for as long as the editor runs; attaches to an editor already open on the file. See [Waking the agent](agents.md#waking-the-agent-from-the-editor) | on when an agent runs `acm edit <file.md>` (Pi, Claude Code or Codex); an error in your own terminal, unless `ACM_NOTIFY=1` |
| `--wait` | Exit with the first such line, or at once when sent work is unanswered; the editor keeps running. Like `--notify`, only for an agent | off |
| `--no-notify` | Do not listen, even when an agent runs the command (`ACM_NOTIFY=0` does the same; `ACM_NOTIFY=1` listens whoever runs it) | listen only under an agent |

```text
--8<-- "edit.txt"
```

The old spelling `acm notes.md` is refused with a hint to use `acm edit notes.md`.

## acm stop { data-toc-label="stop" }

Stops the ACM in the background, and with it the documents open there. Editors started in a terminal of their own stay.

## acm skill { data-toc-label="skill" }

Opens your `acm-user-preferences` skill in the editor. The skill is yours and ACM doesn't maintain it: your agent creates it when you tell it a lasting preference or ask it to interview you, or use **Create your preferences** in Settings. Until it exists, `acm skill` says so and exits. Takes the same `--port`, `--allow-host`, `--asset-root` and `--no-open` options as `acm edit`.

## acm project { data-toc-label="project" }

A project keeps the documents, sources and notes of one piece of writing together. Everything in it is an ordinary file; ACM keeps only the grouping.

| Command | What it does |
| --- | --- |
| `acm project` | Lists your projects. `--json` for JSON |
| `acm project new <name>` | Makes the project and its folder, `~/Documents/writing/<name>`. `--folder <dir>` uses another folder, new or one you already have; `--about "<text>"` says what it is |
| `acm project show <name>` | Lists its documents (newest first), sources and notes. `--json` for JSON |
| `acm project add <name> <file.md>...` | Puts documents that live elsewhere in the project. They do not move |
| `acm project remove <name> <file.md>...` | Takes those documents out |
| `acm project remove <name>` | Forgets the project. Its folder and every file stay |

The project's folder is laid out like this:

```text
reading-on-screens/
  draft.md            each .md here is a document
  sources/links.md    a line per link; PDFs and other files sit beside it
  notes/              one small .md per note
```

Each line of `sources/links.md` is a link and why it matters, for example `- [Calm technology](https://calmtech.com): where the idea comes from`.

## acm serve { data-toc-label="serve" }

Serves one document to the people and agents a sign-in proxy lets in: Cloudflare Access in front of a tunnel from your laptop (`--auth cloudflare`), Google Cloud IAP (`--auth iap`), or any proxy that passes the user in a header (`--auth header`). Each person's comments are signed with the user the proxy vouches for. See [Serving behind a proxy](serving.md) for every option, a laptop setup and a Cloud Run example.

## acm threads { data-toc-label="threads" }

Lists every comment thread, SUGGEST cards included: id, message count, authors, flags and the start of the anchor. Inline suggestions without a comment are not listed. `acm reply`, `accept`, `reject` and `resolve` take the `#id` in place of a phrase, which is how to name one of two threads that say the same thing. Put it in quotes (`acm reply "#1x2y3z" "Done."`): a shell reads a bare `#` as a comment. An id comes from the comment's text, so list again after a change: two identical comments are told apart by a number (`#1x2y3z.1`) that moves up when the first one goes.

```text
--8<-- "threads.txt"
```

- `[SUGGEST]` marks a SUGGEST card that can still be applied.
- `[seen]` marks a thread you marked seen in the editor; an unmarked line is unseen.
- `[suggestion]` marks a thread on an inline suggestion. It has a seen state only once you have commented there: from then it counts as unseen until you mark it seen. In `--json`, `seen` is `null` until then.
- `[edit requested]` marks a thread where someone asked for an edit (**Ask agent to edit**, or a reply reading `please suggest an edit`) and no SUGGEST card has answered yet.
- `[your turn]` marks a thread whose latest comment is yours (the editor's **Author** setting) and that you have sent: the agent owes it an answer. The last line counts them.
- `[not sent yet]` marks a thread whose latest comment is yours but that you have not sent to the agent: you are still writing, so an agent leaves it alone. It is counted on its own in the last line, never as `[your turn]`. The sent state lives in the open editor's memory, so with no editor open on the document every waiting thread reads as `[your turn]`, and after the editor restarts you press **Send** again. An editor that is open but does not answer makes every waiting thread read as `[not sent yet]`, with the reason on stderr: unknown never means the agent's turn.
- `--resolved` lists the threads that are no longer in the document instead, newest first, with every comment in full: resolved ones, suggestions that were applied or rejected, and comments that were deleted or went with their text. Words after it search the text, the comments, the names and the dates: `acm threads --resolved towpath sam 2026-12-30`. A thread that is back in the document isn't listed.
- `--your-turn` lists only the `[your turn]` threads. The last line still counts the whole document.
- `[group <id>]` is the group a thread's edit or note belongs to, and `[about the group]` says its last comment is about all of it.
- `--json` prints the same list as JSON, with every comment of a thread in full under `comments` (`author`, `body`). A thread not sent yet has `awaitingSend: true` and `awaitingAgent: false`.

## acm status { data-toc-label="status" }

Tells the page open on the document how the agent is getting on: `acm status working "redrawing the charts"` while it is at it, `acm status ready` when it is your turn. ACM counts the answers to what you sent by itself; this adds what the document can't show, since an agent often writes all its answers at once, or is still at work after the last one. The note is optional and kept to 80 characters. Nothing is written to the document, and with no editor open the command says so and does nothing.

## acm guide { data-toc-label="guide" }

Puts threads in the order the person should take them, each with a line on what is wanted: `acm guide "<phrase>" "<what is wanted>" ["<phrase>" "<what is wanted>" …]`. The open page then offers a [guided review](reviewing.md#go-through-a-review-one-item-at-a-time).

```bash
acm guide "which mill" "Say which mill you mean" "#1x2y3z" "Take or leave the shorter ending"
```

- A `<phrase>` finds a thread as in `acm reply`. One edit of a group stands for the whole group.
- The document itself doesn't change. The order is kept in `.acm/guide/` beside it, and a new one replaces it.
- With no words it prints where each step stands: `open`, `answered` (your turn) or `settled`. `--clear` takes the guide away.
- A thread that waits on you can't be a step: answer it first.

## acm comment { data-toc-label="comment" }

Adds a new comment on a span of prose: `acm comment "<span>" "<text>"`.

| Option | Meaning |
| --- | --- |
| `--reply`, `-r` | Reply to the thread whose comment matches the first argument, instead of starting a new one (same as `acm reply`) |
| `--group <id>` | Add the new comment to group `<id>` (written as `NOTE[g:<id>]:`), so the reviewer can resolve the notes together |

```text
--8<-- "comment.txt"
```

## acm reply { data-toc-label="reply" }

Replies to the thread whose comment text matches `<phrase>`: `acm reply "<phrase>" "<text>"`.

```text
--8<-- "reply.txt"
```

| Option | Meaning |
| --- | --- |
| `--group <id>` | One reply about the whole group, its reason for example: `acm reply --group <id> "<text>"`. It names no thread, and shows on the group's card |

A reply to something said about a whole group is about the group as well, without the option. A suggestion stays in its own thread.

To answer a whole review in one write, pass a JSON file:

```bash
acm reply --batch round.json
```

```json
[
  ["reply", "Which bridge", "The one by the lock."],
  ["suggest", "--after", "past the lock", " and over the bridge", "--group", "route"],
  ["suggest", "--direct", "map-old.png", "map.png"],
  ["resolve", "#1x2y3z"]
]
```

- Each item is a command as a list of its words: `reply`, `comment`, `suggest`, `accept`, `reject` or `resolve`, with their own options.
- Either every item is written or none is. Items that can't be made are all named, and the command exits 1. That includes two items that change the same text, a `--direct` change that touches another item's change, and an item that would leave markup the editor can't show or apply.
- Every item is matched and checked against the document as it was before the file ran, so an item can't match what another one adds. Only `["reply", "--group", "route", "…"]` may name a group the same file makes, to say what it is for. What someone else changes in that moment is merged, and a problem it causes is a warning, as for every command.
- An item can also be `{ "id": "bridge", "match": "Which bridge", "insert": "{>>@claude: The one by the lock.<<}" }`: a reply given as markup, author included.
- A reply that is already there is skipped.

## acm suggest { data-toc-label="suggest" }

Proposes new wording for a span of prose as a SUGGEST card: `acm suggest "<span>" "<new wording>"`. An empty new wording proposes deleting the span.

| Option | Meaning |
| --- | --- |
| `--group <id>` | Add the card to suggestion group `<id>`, so the reviewer can accept the set in one step |
| `--after` | Suggest adding text after the span: `acm suggest --after "<span>" "<text>"` |
| `--edit` | Reword your own pending suggestion: `acm suggest --edit "<phrase>" "<new wording>"` |
| `--direct` | Change the span at once, with no suggestion: `acm suggest --direct "<span>" "<new text>"` |

```text
--8<-- "suggest.txt"
```

The line breaks the text of `--after` starts with say where it goes:

| Starts with | Goes | Written as |
| --- | --- | --- |
| no line break | in the sentence, right after the span: include the space before it | `{++…++}` |
| one | on a line of its own after the span's line, such as a list item | a SUGGEST card on that line |
| two | in a block of its own after the span's paragraph or list | `{++…++}` |

With `--group` it is always a SUGGEST card, because `{++…++}` can't carry a group.

`--edit` finds the suggestion as `acm accept` does and keeps its thread and group. If you have asked for an edit on it since, the reworded card moves below your request. A SUGGEST card by another author is refused.

`--direct` is for text the reviewer has already agreed to, such as the path of a new picture. A comment on the span stays.

## acm accept and acm reject { data-toc-label="accept, reject" }

Accept puts a SUGGEST card's wording in place; reject keeps the original text. Either way the card's markup leaves the file and any replies stay on the span. Inline suggestions (`{++…++}`, `{--…--}`, `{~~…~~}`) are named by their new wording, or for a deletion by the text it removes. An agent withdraws its own pending suggestion with `acm reject`.

| Form | Acts on |
| --- | --- |
| `acm accept "<phrase>"` | The one suggestion whose proposed wording matches `<phrase>` (a deletion also matches the text it removes) |
| `acm accept --group <id>` | Every card in the group, in one write |
| `acm reject "<phrase>"`, `acm reject --group <id>` | The same, rejecting |

```text
--8<-- "accept.txt"
```

```text
--8<-- "accept-group.txt"
```

## acm resolve { data-toc-label="resolve" }

Removes the thread whose comment matches `<phrase>`, comments and anchor markup, and keeps the prose: `acm resolve "<phrase>"`.

```text
--8<-- "resolve.txt"
```

## acm spell { data-toc-label="spell" }

Checks spelling with the variant (British or American) and personal dictionary set in the editor.

| Form | Does |
| --- | --- |
| `acm spell` or `acm spell list` | Lists flagged words with suggestions and line numbers (`--json` for JSON) |
| `acm spell suggest [word…]` | Adds one SUGGEST card per flagged occurrence, all in group `spelling` (change with `--group`) |
| `acm spell replace "<word>" "<fix>"` | Replaces every flagged `<word>` in the document, keeping its case |
| `acm spell add <word…>` | Adds words to your personal dictionary, for every document |
| `acm spell ignore <word…>` | Stops flagging words in this document only |

```text
--8<-- "spell.txt"
```

```text
--8<-- "spell-suggest.txt"
```

## acm heal { data-toc-label="heal" }

Heals markup that renders as raw braces or a SUGGEST card that cannot apply (a comment nested in another or trapped inside an inline suggestion, a comment inside an anchor's span, an anchor spanning paragraphs) and reports how many issues remain. Snapshots first.

`acm heal --check` lists every problem with its line, thread and reason, and writes nothing. It exits 1 when there are any. `--json` prints them as JSON.

## acm wrap { data-toc-label="wrap" }

Hard-wraps prose at `[width]` columns (default 88, minimum 20). Markup is never split across lines, so threads and seen state survive.

## acm history { data-toc-label="history" }

Lists the last `[n]` versions (default 20) the editor recorded for the document. The history builds while an editor has the document open.

## acm restore { data-toc-label="restore" }

Replaces the document with a version from `acm history`: `acm restore <sha>`. The current content is snapshotted and recorded first, so a restore can itself be undone. Like every other write, it goes through the editor when the document is live.

## acm decisions { data-toc-label="decisions" }

Lists the last `[n]` decisions (default 20), newest first: each accept, reject and resolve, and each deleted comment, with who made it and what it was about. `--json` adds the wording and every comment the decision took out of the document.

## acm import { data-toc-label="import" }

Converts a Google Doc or Word file into a CriticMarkup document: `acm import <Google Docs URL | file.docx> [out.md]`. Comments keep their authors; tracked insertions and deletions become inline suggestions. It writes the output file directly, replacing an existing file without a snapshot. See [Getting started](getting-started.md#import-a-google-doc).

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `ACM_DOC` | review commands, `bun run start` | The document, when `--doc` is not given (`bun run start` refuses to start without it) |
| `ACM_AUTHOR` | review commands, `acm edit --notify` and `--wait` | The default `--author`, and the name a listening agent has in the page's `@` list (else `claude`) |
| `ACM_PORT` | `bun run start` | Port for the source-mode server |
| `ACM_INSTALL_DIR` | `install.sh`, `bun run setup` | Where to install the `acm` binary |
| `ACM_NO_OPEN` | `acm edit`, `bun run dev` | `1` skips opening a browser tab |
| `ACM_ALLOWED_HOSTS` | `acm edit`, `bun run start` | Extra host names to accept, comma or space separated; set it empty to turn off the Tailscale default |
| `ACM_ASSET_ROOT` | `acm edit`, `bun run start` | The folder images may load from |
| `XDG_CONFIG_HOME` | everything | Settings, projects (`acm.db`), personal dictionary and the list of running editors live in `$XDG_CONFIG_HOME/acm/` (default `~/.config/acm/`) |
