# One ACM stays running, and it belongs to nobody

`acm edit` used to hold its terminal, and an agent's `acm edit <file.md>` held the
document. When either ended, so did the page someone was writing in.

`acm edit` now starts one ACM in the background and returns. While it runs, every
later `acm edit <file.md>` opens its document there. An agent's command then only
listens, so agents come and go and the page stays.

It is started by asking for the home page, never by opening one file: a person who
only ever runs `acm edit draft.md` keeps an editor that ends with `Ctrl+C`.

## Consequences

- `--port`, `--allow-host` and `--asset-root` say how a server runs, so they run a
  separate one in that terminal, as before.
- `~/.config/acm/home.json` keeps the last address, and the next ACM starts there, so
  a page left open finds it again.
- A newer release replaces an older one when someone runs `acm edit` with no file. A
  command that opens one file never does: an agent on another version must not stop
  the ACM a person is using.
- Nothing starts it again by itself. An agent's command could, but it could not tell a
  crash from `acm stop`.
- There is no login item or service: after a restart of the computer, `acm edit`
  starts it.
