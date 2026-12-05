# Public downloads on cdn.hands.build

Hosted files of public releases are copied to a public R2 bucket and served from its custom domain, so they come from the Cloudflare cache instead of the R2 S3 endpoint. The code is `worker/src/lib/public_downloads.ts`.

## Resources

| What | Value |
| --- | --- |
| Bucket | `hands-public-downloads` (location hint WNAM, like `hands-artifacts`) |
| Custom domain | `cdn.hands.build`, attached in R2 > bucket > Settings > Custom Domains (zone `hands.build`) |
| Worker binding | `PUBLIC_DOWNLOADS`, plus vars `PUBLIC_DOWNLOADS_ORIGIN=https://cdn.hands.build` and `PUBLIC_DOWNLOADS_SCOPE` |
| CORS | `worker/r2-cors.json` (GET/HEAD), applied on every deploy |

`deploy-hands-server.yml` creates the bucket and the `hands-public-downloads` queue when they are missing. The custom domain is attached once by hand or through the API (`POST /accounts/{account}/r2/buckets/hands-public-downloads/domains/custom`).

`render-production-config.mjs` binds the bucket. `HANDS_PUBLIC_DOWNLOADS_BUCKET_NAME`, `HANDS_PUBLIC_DOWNLOADS_ORIGIN` and `HANDS_PUBLIC_DOWNLOADS_SCOPE` override the defaults.

- `PUBLIC_DOWNLOADS_SCOPE` controls which releases get public copies. It is either `*` (all releases) or a comma-separated list of `app-slug/channel-slug` pairs. The default is `*`. A list narrows a rollout or a rollback to some apps and channels.
- `PUBLIC_DOWNLOADS_SIGNED_SCOPE` (same format, within `PUBLIC_DOWNLOADS_SCOPE`) controls which releases the signed `/public/r2/{key}` URLs serve from public copies. Those are the URLs app update checks (Android full APKs and delta patches) and share pages hand out. The default is `raft-android/alpha` while it rolls out; empty keeps every signed URL on the R2 redirect.
- An empty origin or an empty scope turns the feature off: `/dl` goes back to signed redirects and the sweep stops.
- Narrowing the scope makes the next sweep delete copies that now fall outside it.

## Behaviour

- `/dl/{slug}/releases/{id}/{file}` runs every release check, then:
  - if the release is in scope and a public copy exists with the asset's size and SHA-256, it answers 302 to the copy on `https://cdn.hands.build/`;
  - otherwise it answers with the signed R2 redirect as before. For an in-scope release it also copies the file in the background (GET only, files up to 500 MB). R2 checks the copy against the asset's SHA-256 as it is written. While a copy runs, a marker object in the Hands bucket (`public-downloads/copying/…`) keeps a burst of requests from starting more copies.
- When a release goes live (publish, or created as active), it is sent to the `hands-public-downloads` queue. The consumer copies its files (installables, checksums, update patches) that have no copy yet, so the first download already comes from the CDN; a release whose files did not all copy is retried (up to 5 times, 150 s apart). As a fallback, every cron run (5 minutes) does the same for releases activated in the last 3 days, up to 2 GB per run.
- The copy has the same key as in the Hands bucket. A file name without an extension that Cloudflare caches by default gets `.bin` appended (`raft-computer-linux-x64` becomes `raft-computer-linux-x64.bin`), so the CDN caches it without a zone cache rule. The download keeps its real name through `Content-Disposition`.
- A signed `/public/r2/{key}` URL checks its signature as before. When the key belongs to a release `/dl` serves by id and that release is in `PUBLIC_DOWNLOADS_SIGNED_SCOPE`, it redirects to the same public copy (or starts the copy, as above). Drafts, hidden releases and QA builds never qualify, so their signed URLs keep the private R2 redirect. Desktop bundle files and feedback attachments are unchanged.
- The channel hop (`/dl/{slug}/{channel}/{file}` → `/dl/{slug}/releases/{id}/{file}`) and every JSON endpoint stay on hands.build.
- Each copy has `Cache-Control: public, max-age=86400` and the asset's `Content-Disposition`.

## Removal

The cron runs every 5 minutes. It lists the public bucket and deletes every copy that no longer belongs to an in-scope release that `/dl` serves by id. `/dl` serves an active release, and a superseded release that is neither hidden nor a QA build.

An active release is served even when it is hidden or a QA build. That is the route's existing rule, and its copy stays until the release is superseded.

When a superseded release is hidden:
- `/dl` stops redirecting to its copy at once;
- the sweep deletes the copy within 5 minutes;
- copies already cached in Cloudflare data centers stay until they expire, at most a day.

To remove a file from the cache sooner, purge its URL in the dashboard (Caching > Configuration > Custom Purge).

## Firewalls

Networks with an allowlist need `hands.build` and `cdn.hands.build`. `*.r2.cloudflarestorage.com` is still used for files without a public copy yet and for files above 500 MB.

## Checking

```sh
curl -sI https://hands.build/dl/<slug>/<channel>/<target>     # 302 to /dl/<slug>/releases/<id>/<target>
curl -sI https://hands.build/dl/<slug>/releases/<id>/<target> # 302 to cdn.hands.build (after the first request)
curl -sI https://cdn.hands.build/<key>[.bin]                  # 200; cf-cache-status shows HIT after a repeat
```
