# Reviewing

This page is for the person deciding. Every comment and suggestion becomes a card beside the prose, and each decision you make is written straight back into the `.md` file.

![The ACM editor with inline suggestions in the page and their cards in the right margin](assets/editor-desktop.webp)

## What you see

| In the page | Card in the margin | Your decisions |
| --- | --- | --- |
| Green underlined text with ✓ ✗ | **Add**: an inline suggestion to insert text | Accept, reject, edit, reply |
| A green **Added** card with ✓ ✗ | **Add**: a new heading, a formatted line or a whole added section | Accept, reject, edit, reply |
| Red struck text with ✓ ✗ | **Delete**: an inline suggestion to remove text | Accept, reject, put away, reply |
| Struck old → green new | **Replace**: an inline substitution | Accept, reject, edit, reply |
| Struck span followed by green wording | **Suggested edit**: a SUGGEST card on an anchored span | Apply, Apply & resolve, Reject, edit, reply |
| Yellow highlight with dots | A comment thread on that span | Reply, Suggest edit, Mark seen, Resolve |
| A **Note** pill in the text | A point comment (no highlighted span) | Click it to open its card |
| Yellow highlight, no card | A plain highlight, a marking only | Edit the text |

- Replace and Suggested edit look alike in the page; the card label tells them apart. Both are suggestions, but only SUGGEST cards can join a suggestion group or be accepted from the shell.
- Click a suggestion, an **Added** card or commented text in the page to bring up its card in the margin, or the sheet at the bottom of a narrow window.
- Each card shows its author (`@claude`, `@Sam`), coloured per author. Authors are self-declared labels, not accounts.
- A pill above the cards counts the comment threads, and the suggestions you have replied to, that you have not marked seen ("4 open"), and reads "all caught up" when there are none. Its ↑ and ↓ arrows step through the cards.
- A document with no cards uses no margin and stays centred; the comments button in the header shows or hides the margin by hand.
- The header shows the file name (hover for the full path), the word count, the save state, and **live** while the editor owns the file.

## Decide on a suggestion

- **Accept** applies the change and strips its markup from the file. **Reject** keeps the original text and strips the markup.
- Inline suggestions have ✓ and ✗ next to the text, on the **Added** card in the page, and on their card in the margin.
- A SUGGEST card has **Apply**, **Apply & resolve** and **Reject**. **Apply** puts the new wording in place and, by default, keeps any replies on the new text. **Apply & resolve** also removes the replies. With **Apply also resolves** turned on in Settings, Apply and Apply all remove the replies too.
- A suggestion whose anchor text no longer exists in the document still shows its suggested wording but offers no Apply.
- **Edit** (pencil) changes the proposed wording before you accept it, keeping the original author.

## Accept a group in one step

![A group's card in the margin: its reason, Apply all, Reject all and Reply, and one line for each edit](assets/suggestion-group.webp)

Suggestions that only make sense together (a moved clause, a spelling pass) carry a shared group tag. In the page, a ⛓2 after a suggestion marks a member of a two-card group. In the margin a group has one card: what the change is, the reason for it, and **Apply all**, **Reject all** and **Reply**. Each of its edits is one line beside its place in the text; click one for its full card, to decide or answer that edit alone. The whole group lands as one change, so one undo reverts it.

- **Reply** on the group's card is one answer about all of it, and agents read it that way. **Mark seen** there covers the whole group.
- **2 edits ▾** opens the list of them. Untick the ones to leave open; there is **Apply & resolve all** too.
- On a phone the group stands at the top of the sheet of each of its edits.

Comments can share a group too (an agent writes them with `acm comment --group <id>`). The group's card then offers **Resolve all N notes** in one step.

## Go through a review one item at a time

An agent can put what needs you in the order to take it, which is often not the order it has in the text. ACM then offers a **Guided review** at the bottom of the page. It never starts by itself: press **Start**.

![A guided review: one item under its paragraph, with what is wanted, and the rest of the text faded](assets/guided-review.webp)

Each item opens in the page, right under its paragraph, with a line on what is wanted. The rest of the text fades and the margin cards step aside. Write in the page as usual, then:

- **Done** resolves the comment, **Apply** or **Reject** decides the edit (or the whole group), and **Reply** answers it. Each goes on to the next item.
- **Skip** leaves it open and goes on. `←` and `→` go back and forth.
- **×** or `Esc` leaves. **Go on** picks it up at the first item still open, also after a reload.

What you or an agent settled meanwhile is passed over. The items are ordinary comments and suggestions: you can also decide them from their cards. Put the offer away with its ×; the command palette (`Cmd+K`) still has it.

## Comment, reply and resolve

- **Select text** to reveal **Add comment** and **Make suggestion** beside the selection, or press `Cmd+Option+M` / `Cmd+Option+S` (`Ctrl+Alt+M` / `Ctrl+Alt+S` on Windows and Linux). The comment box takes the cursor, so you can type straight away.
- **Reply** adds a comment to the thread. **Suggest edit** on a thread proposes new wording for its span.
- Type `@` in a comment or reply to list everyone who has commented in the document, and any agent listening now. Type more to narrow the list, move with the arrows and pick with Enter or Tab; Esc closes the list and keeps your text. The name stands out in the comment, and the file keeps plain `@name`. It does not direct the comment to that person yet.
- **Mark seen** records that you have read a thread, and hides its card unless **Show seen comments** is on. To read one hidden card again, click its text in the document: it shows until you click elsewhere or press Escape, still marked seen, and the others stay hidden. Agents see the same seen state in `acm threads`.
- An inline suggestion you have replied to has **Mark seen** too. It stays in the document, still to accept or reject, and becomes unseen again when someone else comments on it or its wording changes. A suggestion you have not replied to stays visible until you decide it.
- **Resolve** removes the whole thread, comments and anchor markup, keeps the prose and moves to the next card. It is gone from the file and kept in the **Resolved** list; **Undo** in the message takes it back.
- **Resolved** beside **Open** at the top of the comments lists the comments that are no longer in the document, newest first: what each was about, what was said and how it ended. Suggestions you applied or rejected and comments that were deleted are there too. Search it by a word, a name or a date. **Put back** returns a comment to its text, where it was, or to the end of the document when those words are gone. A suggestion you applied is in the text already, so only what was said about it comes back.
- **Ask agent to edit** on a comment thread with a highlighted span replies "please suggest an edit" and marks the thread seen. An agent running `acm threads` sees it marked `[edit requested]` and answers with a SUGGEST card. Like a comment, it waits for **Send**, and is counted in it; with **Notify agent on each comment** on, a listening agent is woken at once. The button is on only while an agent is listening. With none, it is greyed out and its tooltip says how to start one. To leave a request for an agent that reads `acm threads` later, reply "please suggest an edit" yourself.

## Send your comments to the agent

The pill in the header shows whether an agent is listening (a filled dot) and **Send N to agent**, the threads where you had the last word that the agent has not been sent yet, edit requests included. Nothing reaches the agent until you press it, so you can write as many comments as you like first. Press **Send** at the end of a review round to wake the agent once for all of them, and a message confirms it. `Cmd+Option+Enter` (`Ctrl+Alt+Enter`) presses it from anywhere on the page: text still in an open comment box is posted first, then everything is sent. **Send** is on only while an agent is listening. An agent that uses `--wait` stops listening while it works on what it received, so for these buttons prefer `--notify`.

Click the status side of the pill, or open **Settings > Review**, for **Notify agent on each comment**. Off (the default), your comments and edit requests wait for **Send**; on, each one wakes the agent as it saves. An agent listens with `acm edit <file.md> --notify`; see [Agents](agents.md#waking-the-agent-from-the-editor).

### See whether it is settling

Once you have sent comments more than once, or some have closed since you sent them, a small line stands in the bottom right corner. Click it for the chart: how many comments were in the document each time you pressed **Send**, how many are there now, and how many closed and came since the last time. Comments sent one after another with nothing closed between them count as one round.

## Move through the review by keyboard

| Keys | Action |
| --- | --- |
| `↓` / `↑` with a card selected | Next / previous card |
| `Alt+↓` or `Alt+J` | Next marked item (suggestion, highlight or comment) |
| `Alt+↑` or `Alt+K` | Previous marked item |
| `Alt+Y` | Accept the active inline suggestion |
| `Alt+N` | Reject the active inline suggestion |
| `Cmd+K` | Command palette |
| `Cmd+\` | Show or hide the project's list, in a document opened from the home page |
| `Cmd+/` | Every shortcut |

The review keys work only when the focus is outside the text (click the card, or step to the suggestion with `Alt+J` / `Alt+K`), so typing `Alt` combinations in the editor never accepts anything. On Windows and Linux use `Ctrl` for `Cmd`.

## Edit the document

- The page stays visual while you edit: headings, bold, italic, underline, strikethrough, inline code, lists, checklists, blockquotes, links, tables, footnotes, images, and maths (`$…$` or `$$…$$`) stay rendered without expanding raw syntax on the active line or shifting paragraphs.
- **Links, maths and images**: click a rendered link to edit its text inline while a floating popover lets you change the text or URL, open it or unlink (`Cmd`-click / `Ctrl`-click still opens it directly). Click a rendered equation to edit its LaTeX with a live KaTeX preview. Hover or click an image and press `✎` to edit its alt text or path. A click selects the whole image, ready for **Add comment**; a right click offers it in the menu. On an image that has a thread, they open the thread and offer **Reply**.
- **Tables**: click a cell (or focus it and press `Enter`) to edit it in place; `Tab` moves between cells. Type `/table` on an empty line to insert one.
- **Footnotes**: type `/footnote` and press `Enter`, or use **Insert footnote** in the toolbar or the command palette. ACM puts the mark at the cursor, adds the note after the ones before it and takes you there to write it; `Esc` or **Back to text** returns you to the mark. A footnote added before others takes its number in reading order, and the later ones move up by one. Click a mark or a note's label to jump between them.
- **Lists**: deleting, moving or inserting an item renumbers the list. Click a checklist box to toggle it; `Enter` continues a checklist and `Backspace` at the start of a heading, bullet, quote or checklist unwraps its prefix cleanly.
- **Collapsible sections**: `<details><summary>…</summary>…</details>` blocks start folded in visual mode (or expanded with `<details open>`). Click the summary line to open or close the section and edit its Markdown body inline; toggling does not modify the file and preserves the raw HTML tags on save.
- **Pasted text**: a draft copied from Google Docs, Word, a writing app or a web page keeps its headings, lists, links, tables and emphasis as Markdown. `Cmd+Shift+V` pastes the words alone.
- **Images**: drag an image onto the page or paste a screenshot. ACM saves it in an `assets/` folder beside the document and inserts the reference. Relative image paths may point anywhere in the document's git repository (or, outside a repository, its folder); `acm edit --asset-root <dir>` names another folder.
- **Toolbar**: the title bar holds undo, redo, the paragraph style (Normal text, Heading 1 to 3), bold, italic, underline (⌘U, written to the file as `<u>…</u>`, since Markdown has no underline of its own), link (opens the link popover in visual mode), bulleted, numbered and checklist lists, and Add comment / Suggest replacement. Each edits the Markdown, the same as the keyboard.
- **Table of contents**: the bars at the left of the page are the headings, indented by level, and the thick one is the section you are in. Point at them to open the list, and click a heading to go there. The header's list button keeps it open; in a narrow window, where the bars don't fit, it is the way to open it.
- **Page view** (on by default in Settings) shows the page's edges on a light grey background, marks where A4 page breaks fall and shows a page count.
- **Unsaved changes**: refreshing or closing the tab before an edit is saved asks first.
- **Raw Markdown**: the `</>` button in the header switches to the exact source with every marker visible.
- **Spelling**: misspellings get a wavy underline. Fix them, add them to your personal dictionary or ignore them.
- **HTML**: a safe subset renders (tables, lists, links, inline formatting). Scripts, styles, event handlers and custom elements are removed or left as source.
- **Who wrote what**: select text to see who wrote it, including the proposer and reviewer of an accepted suggestion. ACM keeps this in `.acm/provenance/` beside the document.

## Put a passage away

Select a passage that doesn't belong, and choose **Put away** beside the selection (`Cmd+Option+X`, `Ctrl+Alt+X` on Windows and Linux). It leaves the page with its comments and waits in a drawer at the left, which the button in the header opens and closes. In a project it waits in the list at the left.

- **Put back** returns it to where it was. When the text around it has changed too much to tell, it goes to the end of its section, and ACM says so. **At the cursor** puts it where you are now.
- A suggested deletion has **Put away** beside Apply and Reject: the text leaves the page, and you keep it.
- Undo brings a passage back too, and takes it out of the drawer.
- The passages are kept in an ordinary file beside the document, `draft.put-away.md` for `draft.md`, which goes when the last one is back. They are not in the word count, the printout or what you share.

## Undo and history

- `Cmd+Z` undoes in the editor, including a group applied in one step.
- While ACM edits a document it records a history of versions. Every agent write through `acm` also takes a snapshot first. See `acm history` and `acm restore` in the [CLI reference](cli.md#acm-history).
- Every accept, reject and resolve, and every deleted comment, is logged with what was said, so resolving a thread doesn't lose it. Comments that go without a decision are kept too, as when an agent rewrites a passage. The **Resolved** list shows them, and `acm threads --resolved` gives them all in full to you or your agent.

**What you type and have not posted is kept** in this browser: it is still there when the document changes, when you open another card and after a reload. If its comment goes away first, your words show at the top of the page until you discard them.

## Narrow screens

On a phone the margin cards move into a bottom sheet behind the "4 open" pill, and the page uses the full width. Every decision stays available. The **Resolved** list opens from that sheet, or from its own pill when no comment is open.

![ACM on a phone-sized screen with the open-cards pill at the bottom](assets/editor-mobile.webp){ .phone }

## Print

`Cmd+P` prints the document with inline suggestions accepted and without markup or cards; SUGGEST cards print the original text. If broken markup would leak braces into the PDF, ACM asks you to fix it first; `acm heal` repairs most cases. Settings offers a **Simple** layout with endnotes and a **Tufte** layout with notes in the margin.
