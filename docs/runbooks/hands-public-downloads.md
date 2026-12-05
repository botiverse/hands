# Public downloads on cdn.hands.build

Hosted files of public releases are copied to a public R2 bucket and served from its custom domain, so they come from the Cloudflare cache instead of the R2 S3 endpoint. The code is `worker/src/lib/public_downloads.ts`.

## Resources

| What | Value |
| --- | --- |
| Bucket | `hands-public-downloads` (location hint WNAM, like `hands-artifacts`) |
| Custom domain | `cdn.hands.build`, attached in R2 > bucket > Settings > Custom Domains (zone `hands.build`) |
| Worker binding | `PUBLIC_DOWNLOADS`, plus var `PUBLIC_DOWNLOADS_ORIGIN=https://cdn.hands.build` |
| CORS | `worker/r2-cors.json` (GET/HEAD), applied on every deploy |

`deploy-hands-server.yml` creates the bucket when it is missing. The custom domain is attached once by hand or through the API (`POST /accounts/{account}/r2/buckets/hands-public-downloads/domains/custom`).

`render-production-config.mjs` binds the bucket. `HANDS_PUBLIC_DOWNLOADS_BUCKET_NAME` and `HANDS_PUBLIC_DOWNLOADS_ORIGIN` override the defaults. An empty `HANDS_PUBLIC_DOWNLOADS_ORIGIN` turns the feature off: `/dl` goes back to signed redirects and the sweep stops.

## Behaviour

- `/dl/{slug}/releases/{id}/{file}` runs every release check, then:
  - if the public copy exists with the asset's size, it answers 302 to `https://cdn.hands.build/<object key>`;
  - otherwise it answers with the signed R2 redirect as before, and copies the file in the background (GET only, files up to 500 MB).
- The channel hop (`/dl/{slug}/{channel}/{file}` → `/dl/{slug}/releases/{id}/{file}`) and every JSON endpoint stay on hands.build.
- Each copy has `Cache-Control: public, max-age=86400` and the asset's `Content-Disposition`.

## Removal

The cron (every 5 minutes) lists the public bucket and deletes every key that no longer belongs to a release `/dl` serves by id: an active release, or a superseded one that is neither hidden nor a QA build. Hiding a release therefore stops `/dl` redirecting at once, removes the copy within 5 minutes, and leaves cached copies in Cloudflare data centers until they expire (at most a day). To remove a file from the cache sooner, purge its URL in the dashboard (Caching > Configuration > Custom Purge).

## Firewalls

Networks with an allowlist need `hands.build` and `cdn.hands.build`. `*.r2.cloudflarestorage.com` is still used for files without a public copy yet and for files above 500 MB.

## Checking

```sh
curl -sI https://hands.build/dl/<slug>/<channel>/<target>     # 302 to /dl/<slug>/releases/<id>/<target>
curl -sI https://hands.build/dl/<slug>/releases/<id>/<target> # 302 to cdn.hands.build (after the first request)
curl -sI https://cdn.hands.build/<key>                        # 200; cf-cache-status shows HIT after a repeat
```
