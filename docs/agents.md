# Agents

Any agent that can read and write a text file can review in ACM. This page covers how to point one at a document and how its writes stay safe while you are typing.

## The file is the API

- The whole review lives in one CriticMarkup `.md` file: prose, comments, suggestions, groups. There is no database or hidden document model.
- An agent reviews by writing [CriticMarkup](syntax.md) into that file. ACM re-reads it and redraws the page within about a second.
- What ACM keeps beside the file (history, snapshots, provenance, decisions, review rounds) sits in a `.acm/` folder next to the document. Seen state and settings live in `$XDG_CONFIG_HOME/acm/` (default `~/.config/acm/`). None of it is needed to read the review.

## The acm-review skill

The [installer](getting-started.md#install) adds the `acm-review` skill for Claude Code and Codex. It teaches the agent:

- which markup to write where: inline suggestions in free prose, SUGGEST cards on text that already has a comment on it;
- to sign every comment with `@name:` so you can tell voices apart;
- to put a long review in the order you should take it, so you can go through it item by item;
- to group edits that belong together, so you accept them with one **Apply all**;
- to write through the `acm` commands rather than editing the file blindly.

With the skill installed, a plain request is enough:

```text
Review notes.md in ACM. Comment on anything unclear and suggest tighter wording.
```

To change how agents review your documents, tell your agent, or ask it to interview you. It saves what you say in your own `acm-user-preferences` skill, which agents load alongside `acm-review` and ACM updates leave alone. Settings offers **Create your preferences** when you have none and **Edit your preferences** when you do; `acm skill` opens an existing one. Don't edit the installed skill under `~/.agents/skills/`: an update moves those edits to a backup.

The skill's source is [`skills/acm-review/SKILL.md`](https://github.com/lucharo/acm/blob/main/skills/acm-review/SKILL.md).

## Writes that never clobber your typing

| How the agent writes | Document live (editor open) | No editor |
| --- | --- | --- |
| `acm` review commands (`acm comment`, `acm suggest`, …) | ✅ merged with your edits through the editor | ✅ written to the file |
| `POST /api/agent-write` | ✅ merged with your edits | ❌ needs a running editor |
| Writing the file directly (`printf >>`, an editor) | ❌ skips the cursor guard; overlapping typing can be lost | ✅ safe |

- Every review command that writes snapshots the document first, into `.acm/snapshots/` beside it. `acm import` is not a review command: it writes its output file directly.
- While the document is live, a write is refused rather than merged when it overlaps the cursor or selection you moved in the last few seconds, or text that changed on disk while the command ran. A write with several places in it is refused only for a cursor in one of them. `acm` waits up to 6 seconds for your cursor to rest or move on before it gives up.
- Matching is by text: `acm suggest "<span>" …` changes nothing unless exactly one place in the prose matches.

A first review from the shell looks like this:

```text
--8<-- "suggest.txt"
```

The [CLI reference](cli.md) lists every command, and the skill holds the full agent workflow.

When you click **Ask agent to edit** on a thread, `acm threads` marks it `[edit requested]`, so an agent knows to answer with a SUGGEST card. Like a comment, it reaches the agent when you press **Send**.

## Waking the agent from the editor

An agent that opens the document with `acm edit <file.md>` is woken each time you hand it work, so you never switch to its chat to say "I left comments". Listening is the default when an agent runs the command: ACM recognises Pi (`PI_CODING_AGENT`), Claude Code (`CLAUDECODE`) and Codex (`CODEX_THREAD_ID`) from the variables each sets in its shell, and behaves as `acm edit <file.md> --notify`. In your own terminal `acm edit` does not listen, and `--notify` or `--wait` there stops with an error, since no agent would read the lines. `--no-notify` or `ACM_NOTIFY=0` turns the default off; `ACM_NOTIFY=1` turns it on for any caller, such as an agent ACM does not recognise. For as long as the editor runs, the command prints one line on stdout per hand-over and nothing else (the editor's own messages go to stderr):

```text
acm: ask #126zf67 Luis "systematic"
acm: comment #115bygy Luis "in the way it builds"
acm: review 3 threads waiting (2 comments, 1 edit request) - run acm threads
acm: pending #115bygy Luis "in the way it builds"
```

- `ask` is **Ask agent to edit**, which adds an edit request to the thread. Like `comment`, it is sent at once only when **Notify agent on each comment** is on; off (the default), it waits for **Send** and is counted in it.
- `comment` is a comment or reply of yours, sent only when **Notify agent on each comment** is on (off by default).
- `review` is **Send to agent** in the header: one line for the waiting threads not sent yet, sent when you finish a round. With the setting off, this is the only line you get: nothing reaches the agent until you press it.
- `pending` opens a new listener with the work you already sent that the agent has not answered, so work sent while no agent listened still arrives. The editor keeps this in memory: after it restarts, press **Send** again.
- `closed` means the editor stopped; the command exits 1. When ACM runs in the background and is replaced by a newer one, the command carries on with that instead.

A thread is the agent's turn when your name (the **Author** setting) wrote its latest comment **and** you have sent it. `acm threads` marks those threads `[your turn]`, so the agent's loop is one rule: on each line, run `acm threads`, answer the `[your turn]` threads, and wait for the next line. Every `[your turn]` thread needs a reply (or a resolve); one left unanswered keeps `--wait` returning at once.

A thread you have written in but not sent is marked `[not sent yet]` instead, and counted on its own line, so the agent leaves it alone while you are still writing. The editor keeps that sent state in memory and `acm threads` asks it for it, so with no editor open on the file every waiting thread reads as `[your turn]`, and after the editor restarts you press **Send** again.

The header pill shows whether an agent is listening and how many threads **Send** would hand over; it counts only threads not sent yet, so it reads **Nothing to send** once the agent has them. **Send** and **Ask agent to edit** are on only while an agent listens, and greyed out otherwise. While the agent has what you sent, the pill shows how far it is, **claude is working · 5 of 13**, and after ten minutes without news since when. Once everything is answered it reads **Ready for you · 13 answered**: click it to go to the first open comment. Click the pill's status, or open **Settings > Review** while it reads Ready for you, for the **Notify agent on each comment** toggle: while no agent listens it is greyed out too (your setting is kept), and the popover shows the command to give your agent, `acm edit <this file> --notify`, with the open document's path filled in. A `--wait` agent stops listening while it works on what it received, so an agent that the person drives from the page should use `--notify`. If the editor is already open on the file, `--notify` attaches to it instead of starting a second editor, so your clicks in that page reach the agent.

In Claude Code, run it under the Monitor tool with `persistent: true`, which wakes the agent on each stdout line for as long as the session lasts:

```text
Monitor (persistent: true): acm edit essay.md --no-open
```

In Pi, run the same command as a background process that wakes the agent on lines starting `acm: `. If the command stops, the editor it started stops with it: run it again.

When ACM runs in the background (after `acm edit` with no file), the document is open there and the command only listens to it, so it can end and start again without closing the page.

For a harness that wakes only when a command finishes, use `acm edit <file.md> --wait`: it exits with the first line, or at once when work you sent is still unanswered, and leaves the editor running (it starts one in the background if none is open). Act on the work, then run `--wait` again.

## Which document the agent edits

The `acm` commands pick the document in this order:

1. `--doc <file.md>`
2. the `ACM_DOC` environment variable
3. the live document of the one running ACM editor

With two editors running and neither of the first two set, the commands refuse and list both editors instead of guessing.

## Passages put away

A person can take a passage out of the document and [keep it for later](reviewing.md#put-a-passage-away). The passages are in `draft.put-away.md` beside `draft.md`, in plain Markdown, each under the heading it came from. An agent can read them there. To propose that a passage is put away rather than cut, it suggests the deletion and says so in a comment: every suggested deletion has a **Put away** button.

## HTTP endpoints

A running editor also answers on its port. The skill documents the request bodies; the ones an agent uses are:

| Endpoint | Does |
| --- | --- |
| `GET /api/doc` | Returns the live content, its version and the document path |
| `POST /api/comment` | Adds a comment on a unique prose span, or at a character offset |
| `POST /api/agent-write` | Merges a whole new content against the file, with the cursor guard |

Every write request must carry the exact `path` from `GET /api/doc` as `documentPath`, or ACM rejects it before writing.
