# Serving behind a proxy

`acm serve` puts one document on a server so people can review it in a browser without installing anything. ACM never logs anyone in: an identity-aware proxy your organisation already runs does that, and ACM signs each person's comments with the user the proxy vouches for ([ADR-0007](adr/0007-proxy-verified-authors.md)). For two people on their own machines, sharing the file (a git branch, a copy) is still the simplest route.

```sh
acm serve draft.md --iap-audience /projects/123456789/locations/europe-west4/services/acm-review
acm serve draft.md --user-header X-Forwarded-Email --allow-host review.example.org
```

| Option | What it does | Default |
| --- | --- | --- |
| `--iap-audience <aud>` | Verify the signed header Google Cloud IAP adds (`x-goog-iap-jwt-assertion`) against Google's keys and this audience | none |
| `--user-header <name>` | Trust this header for the user's address, as oauth2-proxy and most gateways set it; needs `--allow-host` | none |
| `--port <n>` | Port to listen on | `$PORT`, else `8080` |
| `--bind <address>` | Address to listen on | `0.0.0.0` |
| `--allow-host <name>` | Accept only these Host names; repeat for several | with `--iap-audience`, any the proxy forwards |
| `--asset-root <dir>` | The folder images may load from | the document's git repository, else its folder |

Give exactly one of `--iap-audience` or `--user-header`: `acm serve` refuses to start without a way to know who people are.

## What people see

- A request without a verified user gets `401`, the page included.
- `acm edit` (the launcher included), `acm import` and the `acm` review commands on the same machine refuse a document `acm serve` is serving, rather than write past its sign-in.
- Everyone the proxy lets in can read, edit, comment and accept or reject, as in `acm edit`. Who gets in is the proxy's allow-list.
- Comments are signed with the person's name, the part of their address before the `@`. The **Your name** setting shows it and cannot be changed.
- Provenance and the decision history (`acm decisions`) record the full address for every write.
- Each person keeps their own view settings and seen state.

!!! warning "`--user-header` trusts whoever can reach the port"
    Anyone who reaches ACM's port without going through the proxy can type the header themselves. Use it only when the port is reachable through the proxy alone, and name the host people open with `--allow-host`, so a web page that rebinds its own name to the server cannot send the header either. `--iap-audience` checks a signature, so a request that skipped IAP is refused even if the port is reachable.

## The file while it is served

The file on the server is the source of truth for as long as it is served, with its history, provenance and decisions in the `.acm/` folder beside it. Each person's settings and the server's pending decision retries live in ACM's config folder (`$XDG_CONFIG_HOME/acm`, else `~/.config/acm`). Run a single instance, since ACM merges writes inside one process, and keep the document's folder and the config folder on storage that survives a restart. Document history needs `git` on the server. When the review ends, copy the `.md` file (and `.acm/` if you want its history) back to your machine and carry on with `acm edit`.

If two people sign in from the same browser, the second sign-in starts with a clean editor cache, so neither sees or uploads the other's settings. Close the first person's tabs before switching: a tab left open keeps their settings and would save them as whoever is signed in now.

## Example: Cloud Run with IAP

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
  --args=/doc/draft.md,--iap-audience,/projects/$NUMBER/locations/$REGION/services/$SERVICE
for who in you@example.org reviewer@example.org; do
  gcloud iap web add-iam-policy-binding --project=$PROJECT --region=$REGION \
    --resource-type=cloud-run --service=$SERVICE \
    --member=user:$who --role=roles/iap.httpsResourceAccessor
done
```

Open the service URL, sign in, and comment. To take the document back: `gcloud storage cp gs://$BUCKET/draft.md .`

Organisation policies can close this route: a project that allows only internal Cloud Run ingress, or no external load balancers, cannot serve a browser link from outside its network. Ask your platform team where an internal app may live.
