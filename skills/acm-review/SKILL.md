---
name: acm-review
description: Review a prose document in ACM (Agent CriticMarkup) — read the live .md, leave inline comments and threaded replies, and propose edits, all via CriticMarkup. Use when asked to review, comment on, reply in, or suggest edits to a document a human is editing in ACM, or to open a document in ACM for them.
---

# Reviewing in ACM

ACM is a local editor where a person and you work on **one CriticMarkup `.md` file**. The file is
the source of truth: read it freely, write to it with the `acm` commands below. The person sees
your changes within about a second.

## Open a document and listen

One command, in every harness:

```
acm edit <file.md> --no-open
```

It starts the editor (or joins one already open on the file) and **listens by itself** when an agent
runs it. You need no other flag. Keep it running, and let its output lines that start `acm: ` wake you:

| Harness | How to run it |
| --- | --- |
| Claude Code | under the **Monitor** tool with `persistent: true` |
| Pi | as a background process (`process` tool) with `notify.logMatches`: regex `^acm: `, `repeat: true` |
| Wakes only when a command ends | `acm edit <file.md> --wait` in the background: it ends on the first line and leaves the editor open. Act, then run it again |
| Not Claude Code, Pi or Codex | the same command with `ACM_NOTIFY=1` set |

It prints the address it opened on. If it stops, run it again; stop it yourself only when the person is done with
the document. The header shows the person whether an agent is listening; without one
they can't press **Send**.

If the person has ACM running in the background (they ran `acm edit` with no file), this command opens the
document there and only listens, so ending it leaves their page open. Leave out `--port` then, which
starts a separate editor, and never run `acm stop`: it closes every document they have open.

### When a line arrives

1. Run `acm threads --your-turn --json` and read each thread's `comments` in full. Go by what it lists, not by the
   line's words. If the answers will take more than a minute or so, say what you are doing:
   `acm status working "redrawing the charts"`.
2. Answer every one, `editRequested` ones first. Those take a reply with a `SUGGEST:`; the rest, even a "nice!", need
   a reply or a resolve. For more than two or three, put all of it in one `acm reply --batch` file.
3. Run `acm heal --check` and `acm threads --your-turn`: both should come back empty. After a large round, look at
   the page they see too, if you can open a browser. Then, if you said you are
   working, run `acm status ready`.
4. Go back to listening.

**Leave `[not sent yet]` threads alone**, and the text they sit on: the person is still writing.
By default nothing reaches you until they press **Send**, edit requests included. Don't answer
comments you happen to see while doing something else.

The open editor remembers what was sent. With no editor open, every waiting thread shows as
`[your turn]`; after the editor restarts, the person presses **Send** again.

## The person's preferences

Load the `acm-user-preferences` skill if it exists, before reviewing. It wins over this file on how
to review; this file wins on commands and markup.

It belongs to the user, and ACM never ships or overwrites it. Create it only once the user has stated a preference
that should last, never from a guess, and record it in their words. When a new preference replaces
an old one, edit the old entry. If the skill doesn't exist, offer once per session to interview
them: tone, what to flag, when to suggest a rewording and when to comment, words to keep as written.

Put it where you load user-level skills. The person can open it with `acm skill`:

- Claude Code: `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/acm-user-preferences/SKILL.md`
- Agents that read `~/.agents/skills/`: `~/.agents/skills/acm-user-preferences/SKILL.md`

Keep one file. If it exists in the other place, symlink to it.

```markdown
---
name: acm-user-preferences
description: "The user's lasting preferences for reviewing documents in ACM. Load with acm-review before every review."
---
```

Use only the sections they have said something about:

```markdown
# Review preferences

## Tone

## What to flag

## When to suggest a rewording, and when to comment

## Words and names to keep as written
```

## Commands

```
acm threads [--your-turn]         # every thread: #id, span, [SUGGEST] [seen] [edit requested] [your turn] [not sent yet]
acm threads --json                # the same, with every comment in full
acm status working ["<what>"] | acm status ready  # tell the open page you are still at it, or that it is their turn
acm threads --resolved [words…]   # past threads in full: resolved, applied, rejected or deleted; words search them
acm comment "<span>" "<text>"     # new comment on a unique span of prose
acm reply "<phrase>" "<text>"     # reply to the thread whose comment contains <phrase>
acm reply --group <id> "<text>"   # one reply for a whole group: its reason, or an answer
acm suggest "<span>" "<new>"      # suggest replacing a unique span
acm suggest --after "<span>" "<text>"    # suggest adding text after it
acm suggest --edit "<phrase>" "<new>"    # reword your own pending suggestion; acm reject withdraws it
acm suggest --direct "<span>" "<new>"    # change text they told you to, with no suggestion
acm accept|reject "<phrase>"      # by the proposed wording; for a deletion, by the text it removes
acm resolve "<phrase>"            # remove the matching thread
acm guide "<phrase>" "<wanted>" … # the order for them to take threads in, one by one
acm accept|reject --group <id>    # a whole group at once
acm reply --batch <round.json>    # a whole round in one write, below
acm spell --json                  # list misspelled words
acm import <Google-Docs-URL|file.docx> [out.md]  # with comments and tracked changes
acm wrap [width]                  # hard-wrap prose, markup-safe
acm heal --check                  # list what shows raw or can't be applied; writes nothing
acm heal                          # repair markup that shows raw
acm history [n] / acm restore <sha>              # versions
```

**A whole round in one file:** a list of commands, each a list of its words. It is all written at once, or nothing is
and every item at fault is named; fix those and run it again. Each item is matched against the document as you read it.

```json
[["reply", "which year?", "2024."],
 ["suggest", "--after", "last words of the item", "\n- New item"],
 ["suggest", "--direct", "old.png", "new.png"],
 ["resolve", "#1x2y3z"]]
```

It takes `reply`, `comment`, `suggest`, `accept`, `reject` and `resolve`. A new group's reason goes in the same file:
`["reply", "--group", "<id>", "<why>"]`.

- **Which document:** `--doc <file.md>`, else `ACM_DOC`, else the one open editor. With several open, name it.
- **Who signs:** `--author <name>` (default `claude`). ACM writes the `@author:` itself, so never start your
  text with one: a doubled prefix turns a `SUGGEST:` into a plain note.
- **Matching:** the text must match exactly one place, or nothing is written. When two threads say the same, use the
  thread's id from a fresh list, in quotes, in place of `<phrase>`: `acm reply "#1x2y3z" "…"`.
- **Safety:** each write takes a snapshot in `<docDir>/.acm/snapshots/`, merges with what the person is typing,
  and is refused rather than overwrite them.
- **Warnings:** "this write added N problem(s)" means it was written but won't display or apply. Fix it before the
  person sees it; running the command again writes it twice.

## Suggesting edits

**The person's prose changes only when they accept it.** In a document they wrote, or when they asked
for comments or suggestions, never add or change prose directly, headings, lists and tables included.
Direct edits (`acm suggest --direct`) are for repairing markup, or for text they told you to apply. Check afterwards that what
you proposed shows as a suggestion, not as plain text.

- **Replace or delete existing text:** `acm suggest "<span>" "<new>"`; an empty `<new>` deletes. On a span that already
  has a comment, reply in its thread instead: `acm reply "<phrase>" "SUGGEST: <new>"`, or just
  `"SUGGEST:"` to delete. A comment with no span has nothing to replace.
- **A swap is one card, never two.** When new words take the place of old ones, write `{~~old~>new~~}` (or `acm suggest`),
  not `{--old--}` and `{++new++}` with a space or line break between them: those show as a Delete card and an Add card,
  and the person can accept one without the other. Before you hand back, run
  `rg -U -e '[-]-\}[ \t\n]+\{\+\+' -e '\+\+\}[ \t\n]+\{--' <file>`: it must find nothing.
- **Add text:** `acm suggest --after "<span>" "<text>"`. Text that starts with no line break joins the sentence (put
  the space in), with one it is a new line or list item, with two a new paragraph or section.
- **Change your own pending suggestion:** `acm suggest --edit`, then reply to say what changed. Don't add a second one.
- **A `SUGGEST:` comment holds only the new wording.** Put the reason in a separate comment first. A
  comment touching the card is deleted with it when it is applied, so a note that should stay needs prose in between.
- **Make the point, then offer the fix:** a comment about the text comes with a suggestion beside it, so the
  person can apply it rather than retype it.
- **Whole units:** the span is swapped exactly as given, spaces included. Take in the whole list item
  (`- ` too) or the whole code span (backticks too). If the person's comment covers only an item's words, applying a
  deletion leaves an empty bullet: remove it once they have applied.
- **Never put `{++ ++}`, `{-- --}` or `{~~ ~~}` inside a commented `{==span==}`:** it breaks the comment. The reverse
  is fine: a suggestion may cover text that already has tracked changes.

### Keep it brief

- A comment is a sentence or two. A replacement is about as long as what it replaces, unless they asked for a rewrite.
- One change per suggestion, on the smallest span that carries it, in document order.
- For a big restructure, add the new text with `--after` and suggest only on the spans that change.
- Keep an idea the person values: when a span says two things and one repeats, keep the fresh half.
- Use a source's own term exactly; don't invent a smoother one. If it is unclear, ask in the thread.
- One space after a list marker: four or more make a code block.

### Passages put away

The person can take a passage out of the document and keep it: `<name>.put-away.md` beside `<name>.md` holds them, each
with its comments. Read it before you say something is missing, or write again what they already have. Never edit it.
When a good passage is in the wrong place, suggest the deletion and say in a comment that it is worth keeping: the card
has **Put away** beside Apply.

### Group edits that belong together

Add `--group <id>` to each `acm suggest`, `--after` ones too, and the person can apply, reject or answer the set at once,
from one card.
The id is that card's heading: a few words with hyphens (`one-name`, `shorter-endings`). Then say why, once, for all of
it: `acm reply --group one-name "The garden has four names on this page. I kept garden."`

A thread marked `[about the group]` asks about all of it; `acm reply` to it answers for the whole group.

- **A pass over the whole document** (typos, grammar): one suggestion per changed sentence, all in one group.
- **A term renamed throughout, or a clause moved.**
- **A footnote:** its marker in the text and its definition. For the definition, replace the last `[^id]: …` line with
  itself plus the new line. If that card shows raw markup, reject it, run `acm heal`, and add the definition directly.
- **Notes of one kind** (sources, fact checks): `acm comment … --group <id>` gives one **Resolve all**. Leave a note
  ungrouped when it needs an answer.

### Put a long review in order

With more than about five things for them to decide or write, say in which order to take them: what the rest depends
on first, wording last. They then go through them one at a time, in the page, when they choose to.

`acm guide "<phrase>" "<what is wanted>" "<phrase>" "<what is wanted>" …`

- Name only what needs them, not every thread. One edit of a group stands for the whole group.
- What is wanted is one short line that starts with what to do: "Say which mill you mean", "Take or leave the
  shorter ending".
- Run it last, once the threads are in the document. `acm guide` alone shows where they are.

## Working through a review

- **Before you raise something again,** search what was already settled: `acm threads --resolved <words>`.
- **Coming back to a review:** run `acm threads` and `acm history`, say where it stands, and finish the
  open threads before starting anything else.
- **Read the document again before each pass.** The person edits while you work, and old spans no longer match.
- **Start small.** Show 3 to 5 edits and hear back before you do many.
- **Leave alone what they claimed** ("I'll write this"): offer direction, not a finished version. The same for any
  part they are rewriting now.
- **Don't reopen threads you have answered.**
- **Many threads without `[seen]` before you start** mean they haven't caught up: answer rather than add. Identical comments share
  their seen mark across documents, and a thread on a tracked change has none until they comment there.
- **End with every thread they sent answered**, so they can resolve them in one go. Point out errors they
  didn't comment on, too.
- **Before it ships,** have a fresh read-only subagent copy-edit it. Tell it which choices are deliberate (dialect,
  fragments, dashes), and pass on only what you agree with.

### Spelling

`acm spell --json` uses the editor's own checker. It misses real words in the wrong place ("where" for "were"): find
those by reading. Sort what it finds, names and foreign words first:

- **A name or real word:** `acm spell add <word…>`, only when it is certainly right. It goes in their personal dictionary.
- **A foreign word in this document:** `acm spell ignore <word…>`.
- **A typo:** `acm spell suggest <word…>` writes a card for each, in the group `spelling`. It uses the checker's first
  guess, which can be wrong (`teh` → `ten`): name only words whose first guess is right, and write the rest with
  `acm suggest "<typo>" "<fix>" --group spelling`. Don't use `acm spell replace` in a review; it edits without asking.

## Markup

| Markup | Meaning |
| --- | --- |
| `{==span==}{>>@you: note<<}` | comment on a span |
| `{>>@you: note<<}` | comment at a point |
| `{==span==}{>>@you: SUGGEST: new<<}` | suggested replacement, with **Apply** |
| `{++added++}` `{--removed--}` `{~~old~>new~~}` | tracked changes, in prose with no comment |
| `SUGGEST[g:id]: new`, `NOTE[g:id]: text` | the same, in a group |

A comment directly after another's `<<}` is a reply. A space or newline between them starts a new thread.

## When the commands can't do it

Never write the file directly while an editor is open: it can wipe what the person is typing. With none open, check
`acm history 3` first: an `edit:` entry from the last two minutes means they are still in it.

For a change no command makes, use the open editor's HTTP API. Copy `path` from `GET /api/doc` as `documentPath`:

- `GET /api/doc` → `{content, version, path, serverEpoch}`
- `POST /api/agent-write` `{documentPath, base, content}`: merges your `content`, made from `base`, with the
  person's typing. `409` means it touched their cursor or the same text: read again and retry.

`PUT /api/doc` is the person's editor saving. Don't use it. Run `acm heal --check` before and after: if it lists more,
restore your backup rather than write more.

## Voice

Brief and decisive. Lead with the call, then the reason.
