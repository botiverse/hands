# Public downloads on cdn.hands.build

Hosted files of public releases are copied to a public R2 bucket and served from its custom domain, so they come from the Cloudflare cache instead of the R2 S3 endpoint. The copies are managed in `worker/src/lib/public_downloads.ts`.

Every route that hands out a stored file asks `worker/src/lib/downloads.ts` where to send the client. A release file goes to its public copy when it has one; everything else gets a private signed R2 URL. Routes do not sign R2 URLs themselves (`worker/test/download_resolver_guard.test.ts` enforces this), so a new download route gets the same behaviour without being wired to the CDN separately.

## Resources

| What | Value |
| --- | --- |
| Bucket | `hands-public-downloads` (location hint WNAM, like `hands-artifacts`) |
| Custom domain | `cdn.hands.build`, attached in R2 > bucket > Settings > Custom Domains (zone `hands.build`) |
| Worker binding | `PUBLIC_DOWNLOADS`, plus vars `PUBLIC_DOWNLOADS_ORIGIN=https://cdn.hands.build` and `PUBLIC_DOWNLOADS_SCOPE` |
| CORS | `worker/r2-cors.json` (GET/HEAD), applied on every deploy |

`deploy-hands-server.yml` creates the bucket and the `hands-public-downloads` queue when they are missing. The custom domain is attached once by hand or through the API (`POST /accounts/{account}/r2/buckets/hands-public-downloads/domains/custom`).

`render-production-config.mjs` binds the bucket. `HANDS_PUBLIC_DOWNLOADS_BUCKET_NAME`, `HANDS_PUBLIC_DOWNLOADS_ORIGIN`, `HANDS_PUBLIC_DOWNLOADS_SCOPE` and `HANDS_PUBLIC_DOWNLOADS_OFF` override the defaults.

- `PUBLIC_DOWNLOADS_SCOPE` controls which releases get public copies. It is either `*` (all releases) or a comma-separated list of `app-slug/channel-slug` pairs. The default is `*`. A list narrows a rollout or a rollback to some apps and channels.
- `PUBLIC_DOWNLOADS_OFF` keeps some download routes on signed URLs, as a rollback for one route without touching the others. It is a comma-separated list of `dl` (`/dl`), `signed-url` (signed `/public/r2/{key}` URLs: Android update checks, share pages, the installer manifest), `electron` (`/electron/...`, the electron-updater feed) and `velopack` (`/velopack/...`). The default is empty: every route uses public copies. `deploy-hands-server.yml` reads it from the repository variable `HANDS_PUBLIC_DOWNLOADS_OFF`, so rolling back one route is: set the variable, rerun the deploy.
- An empty origin or an empty scope turns the feature off: `/dl` goes back to signed redirects and the sweep stops.
- Narrowing the scope makes the next sweep delete copies that now fall outside it.

## Behaviour

- `/dl/{slug}/releases/{id}/{file}` runs every release check, then:
  - if the release is in scope and a public copy exists with the asset's size and SHA-256, it answers 302 to the copy on `https://cdn.hands.build/`;
  - otherwise it answers with the signed R2 redirect as before. For an in-scope release it also copies the file in the background (GET only, files up to 500 MB). R2 checks the copy against the asset's SHA-256 as it is written. While a copy runs, a marker object in the Hands bucket (`public-downloads/copying/…`) keeps a burst of requests from starting more copies.
- Only files an install or an update downloads get public copies: installables, checksums, delta patches, Electron blockmaps, update patches, Velopack packages, CLI runners and desktop bundle manifests and archives (`PUBLIC_COPY_KINDS`). Symbols, mappings, diagnostics and update metadata never do, whichever route asks.
- When a release goes live (publish, or created as active), it is sent to the `hands-public-downloads` queue. The consumer copies its files that have no copy yet, so the first download already comes from the CDN; a release whose files did not all copy is retried (up to 5 times, 150 s apart). As a fallback, every cron run (5 minutes) does the same for releases activated in the last 3 days, up to 2 GB per run.
- The copy has the same key as in the Hands bucket. A file name without an extension that Cloudflare caches by default gets `.bin` appended (`raft-computer-linux-x64` becomes `raft-computer-linux-x64.bin`), so the CDN caches it without a zone cache rule. The download keeps its real name through `Content-Disposition`.
- A signed `/public/r2/{key}` URL checks its signature as before. When the key belongs to an in-scope release `/dl` serves by id, it redirects to the same public copy (or starts the copy, as above). Drafts, hidden releases and QA builds never qualify, so their signed URLs keep the private R2 redirect.
- The Electron and Velopack updater routes (`/electron/{slug}/{channel}/{file}`, `/velopack/{slug}/{channel}/{file}`) answer installers, archives, blockmaps and packages the same way. Update metadata (`latest*.yml`, the Velopack feed) stays on hands.build. An Electron download with a valid `?name=` token keeps the signed redirect, because it is saved under a name made for that request. Each copy is stored with headers taken from the file itself (its file name and type), never from the request that started the copy. A request for several byte ranges at once (electron-updater's multi-range differential download) is still answered by the Worker, because a redirect can answer only one range.
- Private files keep signed URLs: console build downloads, symbols and mappings, signing-job files, feedback attachments, desktop bundle files (content-addressed and shared across releases), and the download link in `release:draft_created` webhooks.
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
