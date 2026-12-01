# Behind an identity-aware proxy, the proxy's user is the author

Amends [ADR-0006](0006-local-only-no-accounts.md). Some reviewers cannot install
ACM, but can sign in to a proxy: Cloudflare Access in front of the author's own
tunnel (the `acm --share` idea of ADR-0006, with a sign-in in front), Google
Cloud IAP, oauth2-proxy. `acm serve <file.md>` runs one document behind such a
proxy. The proxy does the login and the allow-list; ACM still has no accounts,
no user store and no permission tiers. What changes is the author: when ACM is
told how to read the proxy's verified user (`--auth cloudflare` and `--auth iap`
check the proxy's signed header, `--auth header` trusts a plain one), that user,
not a typed `@name`, signs what they write. An agent admitted with a Cloudflare
service token signs with the name the operator gives its Client ID.

The alternatives were to keep the self-declared `@name` behind the proxy (a
reviewer forgets to set it and every comment reads `@You`, and nothing ties a
comment to who wrote it) or to add ACM's own login (the auth system ADR-0006
rejected). Reading an identity someone else verified keeps ACM out of the auth
business while making attribution trustworthy where it matters.

## Consequences

- Only `acm serve` reads an identity, and only with `--auth`; it refuses to
  start without one. `acm edit` is unchanged:
  local, account-free, `@name` self-declared.
- Every request without a verified user is refused (401), the page included.
  The trust boundary is the proxy's allow-list. With a signed identity
  (`cloudflare`, `iap`) ACM accepts any Host the proxy forwards unless
  `--allow-host` names some; a plain header (`header`) needs `--allow-host`,
  the DNS-rebinding guard that loopback gives `acm edit`.
- Comments the editor writes are signed with the user's name (their address's
  local part), and the Author setting is locked to it. Provenance and the
  decision history record the full verified address for every write, which a
  participant cannot forge. The `@name` inside the text is still text: anyone
  who can edit the document can type another, so the record of who wrote what
  is provenance, not the label.
- Everyone the proxy lets in is a full participant (edit, comment, decide).
  Per-person access levels stay out of scope, as ADR-0006 says.
- Each signed-in person keeps their own view settings and seen state, on the
  server and in the browser's cache (a different sign-in clears it). A tab
  left open across a sign-in switch in one browser is not isolated; the guide
  says to close it.
- A proxied instance is marked in the instance registry: local `acm` verbs never
  pick it implicitly or send it settings, and `acm edit`, `acm import` and the
  review commands refuse its document rather than write past it.
- `--auth header` is safe only when ACM's port is reachable through the proxy
  alone; `cloudflare` and `iap` verify the signature, so a request that bypassed
  the proxy is refused even if the port is reachable.
- The file on the server is the source of truth while it is served: run one
  instance (one writer) with the file on persistent storage, and copy it back
  when the review ends.
