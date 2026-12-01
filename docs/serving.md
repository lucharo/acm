# Serving behind a proxy

`acm serve` lets people review a document in their browser without installing anything, and lets agents you trust comment over HTTP. ACM never logs anyone in. A sign-in proxy does that and keeps the list of who may enter: Cloudflare Access in front of a tunnel from your own laptop, Google Cloud IAP in front of Cloud Run, or oauth2-proxy and the like. ACM signs each person's comments with the user the proxy vouches for ([ADR-0007](adr/0007-proxy-verified-authors.md)).

```sh
acm serve draft.md --auth cloudflare --team myteam --audience <aud-tag> --bind 127.0.0.1
acm serve draft.md --auth iap --audience /projects/123456789/locations/europe-west4/services/acm-review
acm serve draft.md --auth header --user-header X-Forwarded-Email --allow-host review.example.org
```

| Option | What it does | Default |
| --- | --- | --- |
| `--auth cloudflare` | Check the signed header Cloudflare Access adds (`Cf-Access-Jwt-Assertion`), with `--team` and `--audience` | none |
| `--team <team>` | Your Cloudflare team: the `<team>` in `<team>.cloudflareaccess.com` | none |
| `--agent <client-id>=<name>` | The name an agent's Cloudflare service token signs its comments with; repeat for several | `agent-` and the start of the Client ID |
| `--auth iap` | Check the signed header Google Cloud IAP adds (`x-goog-iap-jwt-assertion`), with `--audience` | none |
| `--audience <aud>` | Cloudflare: the Access application's AUD tag. IAP: `/projects/<number>/locations/<region>/services/<name>` | none |
| `--auth header` | Trust a header the proxy sets, named with `--user-header`; needs `--allow-host` | none |
| `--port <n>` | Port to listen on | `$PORT`, else `8080` |
| `--bind <address>` | Address to listen on: `127.0.0.1` beside a tunnel on the same machine | `0.0.0.0` |
| `--allow-host <name>` | Accept only these Host names; repeat for several | with a signed header, any the proxy forwards |
| `--asset-root <dir>` | The folder images may load from | the document's git repository, else its folder |

`acm serve` refuses to start without `--auth`.

## What people see

- A request without a verified user gets `401`, the page included.
- Everyone the proxy lets in can read, edit, comment and accept or reject, as in `acm edit`. Who gets in is the proxy's list.
- Comments are signed with the person's name, the part of their address before the `@`. The **Your name** setting shows it and cannot be changed.
- Provenance and the decision history (`acm decisions`) record the full address for every write (`service-token:<client id>` for an agent).
- Each person keeps their own view settings and seen state.
- `acm edit` (the launcher included), `acm import` and the `acm` review commands on the same machine refuse a document `acm serve` is serving, rather than write past its sign-in.

!!! warning "`--auth header` trusts whoever can reach the port"
    Anyone who reaches ACM's port without going through the proxy can type the header themselves. Use it only when the port is reachable through the proxy alone, and name the host people open with `--allow-host`, so a web page that rebinds its own name to the server cannot send the header either. `cloudflare` and `iap` check a signature, so a request that skipped the proxy is refused even if the port is reachable.

## The file while it is served

The file being served is the source of truth for as long as it is served, with its history, provenance and decisions in the `.acm/` folder beside it. Each person's settings and the server's pending decision retries live in ACM's config folder (`$XDG_CONFIG_HOME/acm`, else `~/.config/acm`). Run a single instance, since ACM merges writes inside one process. Document history needs `git`. When the review ends, stop `acm serve` and carry on with `acm edit`; on a server, copy the `.md` file (and `.acm/` for its history) back first.

If two people sign in from the same browser, the second sign-in starts with a clean editor cache, so neither sees or uploads the other's settings. Close the first person's tabs before switching: a tab left open keeps their settings and would save them as whoever is signed in now.

## From your laptop: Cloudflare Tunnel and Access

The document never leaves your machine. A Cloudflare tunnel carries the traffic to it, and Cloudflare Access asks each visitor to sign in (Google, GitHub or a one-time email code) and lets in only the addresses you list. You need a domain on Cloudflare and a free Cloudflare One (Zero Trust) team.

1. **Sign-in.** In the Cloudflare dashboard, under **Zero Trust → Integrations → Identity providers**, add Google (or the one-time PIN, which emails a code). Your team name is the `<team>` of your team domain, `<team>.cloudflareaccess.com`.
2. **Who may enter.** Under **Zero Trust → Access controls → Applications**, create a **Self-hosted and private** application with the public hostname `review.example.com` and a policy that allows the people you name (`you@gmail.com`, `reviewer@example.org`). For agents, create a token under **Access controls → Service credentials → Service Tokens** and add a second policy with the action **Service Auth** that includes it. Copy its **Application Audience (AUD) Tag** from **Edit → Additional settings**.
3. **The tunnel, once.**

    ```sh
    cloudflared tunnel login
    cloudflared tunnel create acm-review
    cloudflared tunnel route dns acm-review review.example.com
    ```

4. **Serve.** Both commands keep running, so start each in its own terminal:

    ```sh
    acm serve draft.md --auth cloudflare --team myteam --audience <aud-tag> --bind 127.0.0.1 \
      --agent <client-id>=claude
    ```

    ```sh
    cloudflared tunnel run --url http://127.0.0.1:8080 acm-review
    ```

5. Send people `https://review.example.com`. They sign in and comment; you see each comment arrive in the file.

A quick tunnel (`cloudflared tunnel --url …`, a `trycloudflare.com` address) has no Access in front of it, so `acm serve` would refuse every request: use a named tunnel as above.

### Agents

An agent sends its service token with each request, and its comments carry the name you gave its Client ID:

```sh
H=(-H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET")
DOC=$(curl -s "${H[@]}" https://review.example.com/api/session | jq -r .path)
curl -s "${H[@]}" -H 'content-type: application/json' https://review.example.com/api/comment \
  -d "{\"documentPath\": \"$DOC\", \"anchor\": \"a unique span of the prose\", \"text\": \"The comment\"}"
```

`GET /api/doc` returns the document's text.

## On Cloud Run: Google Cloud IAP

A container with the Linux release binary, the document on a Cloud Storage volume, and IAP in front. Replace the project, region, bucket and addresses with your own.

```dockerfile
FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git \
 && curl -fsSL https://raw.githubusercontent.com/lucharo/acm/main/install.sh | ACM_INSTALL_DIR=/usr/local/bin sh \
 && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["acm", "serve"]
```

```sh
PROJECT=my-project REGION=europe-west4 SERVICE=acm-review BUCKET=my-project-acm-review
gcloud storage buckets create gs://$BUCKET --location=$REGION
gcloud storage cp draft.md figure.png gs://$BUCKET/
NUMBER=$(gcloud projects describe $PROJECT --format='value(projectNumber)')
gcloud run deploy $SERVICE --project=$PROJECT --region=$REGION --source=. \
  --no-allow-unauthenticated --iap --max-instances=1 \
  --add-volume=name=doc,type=cloud-storage,bucket=$BUCKET \
  --add-volume-mount=volume=doc,mount-path=/doc \
  --set-env-vars=XDG_CONFIG_HOME=/doc/.config \
  --args=/doc/draft.md,--auth,iap,--audience,/projects/$NUMBER/locations/$REGION/services/$SERVICE
for who in you@example.org reviewer@example.org; do
  gcloud iap web add-iam-policy-binding --project=$PROJECT --region=$REGION \
    --resource-type=cloud-run --service=$SERVICE \
    --member=user:$who --role=roles/iap.httpsResourceAccessor
done
```

Open the service URL, sign in, and comment. To take the document back: `gcloud storage cp gs://$BUCKET/draft.md .`

Organisation policies can close this route: a project that allows only internal Cloud Run ingress, or no external load balancers, cannot serve a browser link from outside its network. Ask your platform team where an internal app may live.

## Any other proxy

oauth2-proxy, a corporate gateway or a reverse proxy with its own sign-in usually passes the user's address in a header such as `X-Forwarded-Email`. Run `acm serve draft.md --auth header --user-header X-Forwarded-Email --allow-host review.example.org --bind 127.0.0.1` on the proxy's machine, so nothing reaches the port except through it.
