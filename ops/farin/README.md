# Farin deployment

This deployment uses the Node adapter and runs as the unprivileged `node` user in a Docker container. The app has no published host port; the existing Caddy container reaches it over `supabase_default`. Its resource limit is one CPU and 1 GiB of memory. App data continues to use the hosted Supabase project.

## Environment files

On Farin, keep the runtime variables at `/etc/3fp/production.env` and the build-time static variables at `/etc/3fp/build.env`. Both files should be owned by `root:root`, mode `0600`, and excluded from the source tree. The build file is mounted as a BuildKit secret and is not copied into an image layer. The runtime file must contain only production values, not Vercel's build-only `VERCEL_*` system variables.

The build file needs the static SvelteKit values: `PUBLIC_GOOGLE_MAPS_API_KEY`, `PUBLIC_STRIPE_PUBLISHABLE_KEY`, `PUBLIC_SUPABASE_ANON_KEY`, `PUBLIC_SUPABASE_URL`, `PUBLIC_TURNSTILE_SITE_KEY`, `PUBLIC_URL_BASE`, `TURNSTILE_ENABLED`, and `TURNSTILE_SECRET_KEY`. Runtime secrets belong only in `production.env`.

## Provider integrations

The runtime file includes the existing `GOOGLE_WORKSPACE_SERVICE_ACCOUNT_JSON` and `VERCEL_API_TOKEN`; both integrations were verified on Farin. Rotate both after this validation and replace the values in `/etc/3fp/production.env` (and in Vercel while it remains live). Keep the file at `0600` and recreate the container after replacing values.

Mercury sync connects directly from Farin to `https://api.mercury.com`, using the encrypted API key saved separately for each tenant. No Mercury relay environment variables or shared Mercury token are required. If Mercury IP restrictions are enabled, allow Farin's fixed public egress IP.

`VERCEL_API_TOKEN` continues to support the existing custom-domain registration and renewal integration. A full migration of that workflow needs a replacement domain provider and routing flow.

## Build and run

From the repository root on Farin, build and start the service with:

```sh
docker compose -f ops/farin/compose.yaml up -d --build
```

Check readiness with:

```sh
docker compose -f ops/farin/compose.yaml ps
docker compose -f ops/farin/compose.yaml logs --tail=100 web
```

The Caddy route is in `Caddyfile.fragment`. Add that block to the existing `/root/wazi2/ops/Caddyfile` and reload Caddy after confirming the `3fp-web` container is healthy. Caddy obtains and renews a public certificate with the Cloudflare DNS-01 challenge, so the records can stay proxied.

Farin's host Caddyfile trusts Cloudflare's published IPv4 and IPv6 proxy ranges, with strict `X-Forwarded-For` parsing, so proxied requests retain the visitor IP. Refresh those static ranges if Cloudflare changes its published list. The `3fp.org` and `www.3fp.org` Caddy site uses `tls { dns cloudflare {env.CLOUDFLARE_3FP_API_TOKEN} }`. Set `CLOUDFLARE_3FP_API_TOKEN` in `/root/wazi2/ops/.env` using a token scoped only to the `3fp.org` zone with `Zone:Zone:Read` and `Zone:DNS:Edit`; the existing Farin token remains separate for its other zones. Caddy renews the certificate automatically using DNS-01 while Cloudflare proxying stays enabled. Cloudflare's SSL/TLS mode for this zone is set to **Full (strict)**, which validates Caddy's origin certificate.

Cloudflare's free-plan settings use Always Use HTTPS, HTTP/2 to visitors and the origin, HTTP/3, TLS 1.3, and Early Hints. Early Hints is ready for preload/preconnect `Link` headers; current responses do not emit those hints yet. The `Cache immutable image proxy responses` Cache Rule applies only to `GET /api/media/image` on `3fp.org` and `www.3fp.org`, marks responses eligible, and respects the endpoint's one-year immutable cache headers. Keep application HTML and authenticated API responses dynamic; they return `private, no-store`. SvelteKit's content-hashed assets and static report files are already cached at Cloudflare; report PDFs and images honor their four-hour origin TTL. Smart Tiered Cache and the image optimization add-ons require a paid feature on this account and remain off.

Do not change public DNS until the Farin app and Caddy route have both been checked. The database remains the hosted Supabase project; this deployment must not point the app at the Supabase containers on Farin.

## Scheduled work

The app has no `vercel.json` cron configuration. Existing scheduled API calls are defined by migrations in the hosted Supabase project's `pg_cron`; they continue to call the existing `https://3fp.org` origin after a DNS cutover. Keep `CRON_SECRET` in the runtime environment and verify the hosted schedules before cutover.

## Automatic deployment

The GitHub Actions CI workflow runs on pull requests and pushes to `main`, queuing `deploy-farin` in `farin-production-deploy` (`cancel-in-progress: false`) to deploy only pushes to `refs/heads/main` (passing `github.sha` directly) after `verify`, `build`, and `tests` pass. Publishing a GitHub Release or tag does not trigger CI or deploy to Farin. Farin accepts a dedicated SSH key restricted to the root-owned `/usr/local/sbin/deploy-3fp-release` script (installed from `ops/farin/deploy-release.sh`), which accepts only `refs/heads/main` (rejecting `refs/tags/*` and any other ref with exit code `2`) and waits a bounded timeout on `/run/lock/3fp-farin-release-deploy.lock` so consecutive SSH sessions do not collide during lock teardown.

For `refs/heads/main`, the deployer fetches `refs/heads/main` without tags (`--no-tags`), verifies that the CI-checked commit is an ancestor of `FETCH_HEAD`, enforces fast-forward progression from `/var/lib/3fp-farin-release-deploy/last-successful-commit` (aborting if `refs/heads/main` was rewound or diverged), skips with status `0` when `last-successful-commit` already equals or descends from that commit, and checks out the exact verified commit instead of the floating branch tip, allowing pull requests to merge back to back without manual spacing. After building and starting `3fp-web`, it waits for the container TCP health check and retries both local `http://127.0.0.1:3000/api/health` and public `https://3fp.org/api/health` across brief container and Caddy cutover windows. If cutover or state commit fails or is interrupted (for example, by an SSH disconnect or CI timeout), `rollback()` restores `last-successful-commit`, the previous git checkout, and the previous image, rechecks container health and `/api/health` (or removes the unverified `3fp-web` container when no previous image exists), and exits non-zero. Store the matching private key only as the repository Actions secret `FARIN_DEPLOY_KEY`.

Before each build, `ops/farin/deploy-release.sh` tags the running image as `3fp-road-id:rollback` so Farin retains only the active `3fp-road-id:farin` image and one `3fp-road-id:rollback` image. After health checks pass and `last-successful-commit` is atomically updated, the script removes any retired rollback image, prunes dangling images carrying `org.3fp.service=web` (`docker image prune --force --filter label=org.3fp.service=web`), and caps BuildKit cache at `4gb` (`docker buildx prune --force --max-used-space=4gb`, falling back to `docker builder prune --force --keep-storage=4gb`) without affecting `/root/wazi2` Caddy, `supabase_default`, or other unlabeled host images. On a failed or interrupted deploy, `rollback()` restores `3fp-road-id:farin` and any prior `3fp-road-id:rollback` tag, removes the failed build image, and runs the same non-fatal cleanup before exiting.

To roll back a bad production change, open a revert pull request against `main` and squash-merge it after CI passes so the rollback deploys as a fast-forward commit on `main`.

`/usr/local/sbin/deploy-3fp-release` is installed outside `/opt/3fp-farin-release` and is not updated automatically by normal app deploys. After changing `ops/farin/deploy-release.sh`, refresh the root-owned host copy on Farin via `ops/farin/install-deployer.sh` (or `install` when the SSH key and sudoers rule are unchanged):

```sh
sudo /opt/3fp-farin-release/ops/farin/install-deployer.sh /opt/3fp-farin-release/ops/farin/deploy-release.sh < deploy-public-key.pub
# Or, when only refreshing the script in place:
sudo install -o root -g root -m 0755 /opt/3fp-farin-release/ops/farin/deploy-release.sh /usr/local/sbin/deploy-3fp-release
```

Verify workflow and deployment script changes locally with:

```sh
bash -n ops/farin/deploy-release.sh ops/farin/install-deployer.sh
npm run check:farin
node --test src/lib/server/farinDeploy.test.js src/lib/server/farinDeployRelease.test.js src/lib/server/farinDeployRetention.test.js src/lib/server/farinDockerfile.test.js
npm test
```
