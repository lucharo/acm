# Projects are a grouping, kept in one SQLite file

Amends [ADR-0004](0004-the-file-is-the-api.md). A piece of writing is more than
one file: drafts, the links and PDFs behind them, loose notes. ACM now groups
them into a project. Everything in a project is still an ordinary file; the only
new state is the grouping itself: a project's name, its folder, and the
documents it holds that live elsewhere. That state is `acm.db`, one SQLite file
in ACM's config folder.

A project has a folder, laid out so any tool can read it:

```text
reading-on-screens/
  draft.md            each .md here is a document
  sources/links.md    a line per link, with why it matters; PDFs sit beside it
  notes/              one small .md per note
```

The alternatives were:

- **A folder and nothing else.** No new state, but a paper that lives in a code
  repository, or a letter in another folder, could join a project only by moving.
- **A document store** that imports each file and keeps its versions (docbank and
  the like). It holds a copy, so there would be two drafts to keep in step, and
  other tools would write to the wrong one.
- **Another JSON file beside the settings.** Several ACM processes write at once;
  SQLite orders them and refuses a duplicate name or folder, which the JSON
  files each need their own lock and checks for. Bun carries SQLite inside the
  compiled binary, so it adds no dependency.

## Consequences

- Losing `acm.db` loses the grouping and none of the writing. Nothing written by
  the person or an agent may live only there.
- Versions of a document stay in its hidden git record (`.acm/history.git`), and
  who wrote what stays in its provenance log. The database holds neither.
- An added document is found by its path. If it moves, the project shows it as
  missing until it is added again.
- A document belongs to no project by default: `acm edit <file.md>` needs none
  and does not read `acm.db`.
- The schema has a version. An older ACM refuses a newer file instead of
  changing it.
