# One address for every document, a server for each

Each document has its own server on its own port, in the process that opened it.
Agents and the `acm` verbs rely on that: they find the port in the list of
running editors, and an older ACM can still reach a newer one. But a person moving
between documents changed address each time, and the page stopped when the
process behind it did, often an agent's `acm edit`.

The home page now shows every document at its own address, `/d/<id>/`, and passes
each request on to the server that has the document, whichever process that is.
If the server has gone, the home page opens the document itself.

The alternative was one server that holds every document. It would change every
route, the list of running editors and each verb that reads it, and an agent's
editor would still be a second process to reconcile with.

## Consequences

- When an agent's `acm edit` ends, a page opened from the home page reconnects and
  carries on, with what was typed meanwhile.
- An id is the file's name and a hash of its path, so an address keeps working
  after a restart. It opens only a document ACM was given: one that is open, recent
  or in a project.
- The page asks for everything relative to its own address (`src/client/address.ts`).
  A server from before this is shown at its own port instead.
- The home page answers only on this computer. It can open any Markdown file on it,
  which is more than the one document a tunnel shares.
