# Farin deployment

This deployment uses the Node adapter and runs as the unprivileged `node` user in a Docker container. The app has no published host port; the existing Caddy container reaches it over `supabase_default`. Its resource limit is one CPU and 1 GiB of memory. App data continues to use the hosted Supabase project.

## Environment files

On Farin, keep the runtime variables at `/etc/3fp/production.env` and the build-time static `PUBLIC_*` variables at `/etc/3fp/build.env`. Both files should be owned by `root:root`, mode `0600`, and excluded from the source tree. The build file is mounted as a BuildKit secret and is not copied into an image layer, and `ops/farin/deploy-release.sh` hashes only `PUBLIC_*` assignments into `PUBLIC_ENV_SHA256` (`ARG PUBLIC_ENV_SHA256=unknown` before `RUN --mount=type=secret`) so editing a `PUBLIC_*` value invalidates `npm run build` while keeping `npm ci` cached and keeping secret digests out of Docker metadata. The runtime file must contain only production values, not Vercel's build-only `VERCEL_*` system variables.

The build file needs only the public SvelteKit values: `PUBLIC_GOOGLE_MAPS_API_KEY`, `PUBLIC_STRIPE_PUBLISHABLE_KEY`, `PUBLIC_SUPABASE_ANON_KEY`, `PUBLIC_SUPABASE_URL`, `PUBLIC_TURNSTILE_SITE_KEY`, and `PUBLIC_URL_BASE`. Keep `TURNSTILE_ENABLED` and `TURNSTILE_SECRET_KEY` (and all other runtime secrets) in `/etc/3fp/production.env`—both Turnstile keys are dynamic in `src/env.ts` so they are never baked into `build/` or Docker image layers and can be rotated by recreating `3fp-web` without rebuilding. During deploys, `ops/farin/deploy-release.sh` atomically migrates any legacy `TURNSTILE_ENABLED` / `TURNSTILE_SECRET_KEY` entries from `/etc/3fp/build.env` into `/etc/3fp/production.env` (without overwriting existing non-empty values, preserving `root:root` and `0600`) and scrubs them from `/etc/3fp/build.env`, while `ops/farin/compose.yaml` loads `/etc/3fp/build.env` before `/etc/3fp/production.env` so `production.env` always takes precedence.

Keep `SUPABASE_SERVICE_ROLE_KEY` in `/etc/3fp/production.env` (along with optional `OWNER_INVITE_SECRET` to separate co-owner HMAC signing from the Supabase service-role key, and optional `OWNER_INVITE_TTL_SECONDS` clamped to `[60, 3600]`, defaulting to `900`), so `POST /api/v1/auth/login`, `POST /api/groups/[slug]/owners`, Presence Studio, and `/auth/confirm` read one runtime secret and TTL source of truth in `node build/index.js`. Neither `OWNER_INVITE_SECRET` nor `OWNER_INVITE_TTL_SECONDS` is static in `src/env.ts`, so `/etc/3fp/build.env` never bakes invite secrets or TTLs into Docker layers; updating either value in `/etc/3fp/production.env` and recreating `3fp-web` updates minting, `<24h` renewal, `/auth/confirm`, and redemption atomically without rebuilding the image (rotating `OWNER_INVITE_SECRET` intentionally invalidates previously signed envelopes with `403 invalid_token`).

Because `ops/farin/deploy-release.sh` rebuilds and restarts only `3fp-web` and does not run `supabase db push`, apply forward schema migrations (such as `supabase/migrations/20261202213002_add_atomic_revocable_group_owner_invites.sql`) to the production Supabase database (`https://supabase.3fp.org`) **before** merging to `main` so `public.group_owner_invites`, `group_members_revoke_owner_invites_trg`, and the `service_role`-only RPCs are live ahead of `3fp-web` cutover. The migration is strictly additive and backwards-compatible with pre-cutover `main` (`authenticated` RLS writes on `public.group_members` continue working cleanly), while post-cutover invite write endpoints fail closed (`503`) if the RPCs are absent.

Keep `SOCIAL_TOKEN_ENCRYPTION_KEY`, `OWNER_INVITE_SECRET`, and `SUPABASE_SERVICE_ROLE_KEY` in `/etc/3fp/production.env` (never `build.env`). Encrypted membership contact handoff derives purpose-separated 32-byte AES-256-GCM keys via HKDF-SHA256 (`3fp:membership-contact-handoff:v1`) at runtime in priority order (`SOCIAL_TOKEN_ENCRYPTION_KEY` -> `OWNER_INVITE_SECRET` -> `SUPABASE_SERVICE_ROLE_KEY`), sealing new magic-link handoff tokens with the primary key and accepting any configured key in that ring on open. Keep `SOCIAL_TOKEN_ENCRYPTION_KEY` (and `SUPABASE_SERVICE_ROLE_KEY`) identical across `/etc/3fp/production.env` and any parallel runtime serving `3fp.org`, and verify non-secret HKDF key fingerprints (`mh1-fp:...`) inside the running container without printing secret values:

```sh
docker exec 3fp-web node --input-type=module -e '
import { hkdfSync } from "node:crypto";
for (const name of ["SOCIAL_TOKEN_ENCRYPTION_KEY", "OWNER_INVITE_SECRET", "SUPABASE_SERVICE_ROLE_KEY"]) {
  const raw = String(process.env[name] ?? "").trim();
  if (!raw) continue;
  let ikm = Buffer.from(raw, "utf8");
  if (/^[A-Fa-f0-9]{64}$/.test(raw)) ikm = Buffer.from(raw, "hex");
  else {
    try { const b = Buffer.from(raw, "base64"); if (b.length === 32) ikm = b; } catch {}
  }
  const key = Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), "3fp:membership-contact-handoff:v1", 32));
  const fp = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "3fp:membership-contact-handoff:fingerprint:v1", 8)).toString("hex");
  console.log(`${name}: mh1-fp:${fp}`);
}
'
```

After deploying to `https://3fp.org`, verify that anonymous `private_request` intake responses stay `Cache-Control: private, no-store` (`CF-Cache-Status: DYNAMIC` or `BYPASS`), enforce `Referrer-Policy: no-referrer` on `membership_handoff` URLs, and redact `policy_markdown`, `form_fields`, and `stripe_*` identifiers:

```sh
GROUP_SLUG="<private-request-group-slug>"
curl -sSI "https://3fp.org/groups/${GROUP_SLUG}/membership?membership_handoff=mh1.probe.tag.payload" | grep -iE '^(http/|cache-control:|referrer-policy:|cf-cache-status:)'
curl -sS -D - "https://3fp.org/api/groups/${GROUP_SLUG}/membership/program" | awk 'NR==1,/^$/{print} /^\{/{print}'
```

## Supabase Auth email

Generate the six GoTrue account emails with `node ops/farin/supabase-auth/render.mjs /opt/3fp-supabase/auth-email-templates`. The generator uses the shared 3 Feet Please email layout. On Farin, merge the companion `docker-compose.override.yml` into the existing Supabase Compose overrides. The template service stays on the private 3FP Supabase network.

From `/opt/3fp-supabase`, validate with `docker compose config --quiet`, then run `docker compose up -d auth-email-templates auth`. Check Auth health and verify the subject, button, and optional code in a delivered sign-in email. Keep the template variables intact so GoTrue can render each recipient’s link and code. Locally (with `shellcheck` and Docker Compose installed), `npm run check` type-checks `ops/farin/supabase-auth/render.mjs` against `src/lib/email/branding.js`, and `npm run check:farin` renders the templates into a temporary directory, validates `ops/farin/supabase-auth/docker-compose.override.yml` with `docker compose config --quiet`, and verifies `GOTRUE_MAILER_TEMPLATES_*` filename and healthcheck parity.

## Merch checkout & durable refund rollout readiness

Merch checkout quote binding, opaque guest confirmation/order-lookup tokens (`mgt_...`), Stripe receipt links, and durable refund claims/reconciliation require `MERCH_GUEST_TOKEN_SECRET` (or `STRIPE_CONNECT_STATE_SECRET` as an interim fallback) in `/etc/3fp/production.env`, paired with two coordinated Supabase migrations in `supabase/migrations/`:

- `20261202235000_harden_merch_checkout_and_reconciliation.sql` (checkout admission, payment-reference binding, atomic reprice staging/commit, side-effect leases, and `merch_guest_order_tokens` RLS)
- `20261202235100_durable_merch_refund_claims.sql` (integrated from `#184`: `merch_refunds` durable claim/email columns, `email_delivery_idempotency` RLS ledger, `merch_orders_monotonic_state_guard` trigger, and `claim_merch_order_refund`, `mark_merch_refund_stripe_requested`, `finalize_merch_order_refund`, `release_merch_order_refund_claim`, `reconcile_merch_stripe_refund`, `claim_merch_refund_email`, `complete_merch_refund_email`)

Both migrations are sequenced monotonically after `main` (`20261202202000` `#253`, `20261202205000` `#254`, `20261202213000` `#161`, `20261202213001` `#255`, and `20261202213002` `#224`) and queued `#181` (`20261202234500`). Rather than relying on manual prefix sequencing across concurrent PRs, branches that modify `supabase/migrations/` must update against `main` before merging (enforced by strict required status checks on `main` and `npm run check:migrations`), and if an out-of-order or duplicate tip migration ever lands on `main`, recover it through a normal pull request via a forward `git mv` (unchanged SQL, prefix strictly after `maxBaseVersion`) or `git revert` while earlier migrations in `main~1` remain strictly immutable. If neither guest signing secret is present or either migration has not been applied yet, merch checkout and refund coordination fail closed with HTTP `503` (`signing_secret_missing` / `migration_pending` / `MERCH_REFUND_COORDINATION_UNAVAILABLE`), and Stripe Connect webhooks return HTTP `500`/`503` without sending untokenized receipt emails or duplicating Printful fulfillments/refunds so Stripe automatically retries once rollout completes.

Before merging or deploying this rollout to Farin:

1. **Provision `MERCH_GUEST_TOKEN_SECRET` in `/etc/3fp/production.env` (`root:root`, mode `0600`)**:

   ```sh
   sudo sh -c 'umask 077 && printf "\nMERCH_GUEST_TOKEN_SECRET=%s\n" "$(openssl rand -base64 32)" >> /etc/3fp/production.env'
   sudo chown root:root /etc/3fp/production.env && sudo chmod 0600 /etc/3fp/production.env
   ```

   Also confirm `STRIPE_SECRET_KEY` and `STRIPE_CONNECT_WEBHOOK_SECRET` (or `STRIPE_WEBHOOK_SECRET`) are present in `/etc/3fp/production.env`.

2. **Apply coordinated migrations `20261202235000_harden_merch_checkout_and_reconciliation.sql` and `20261202235100_durable_merch_refund_claims.sql` to the hosted Supabase database** (`supabase db push`) before or alongside container recreation so `public.merch_guest_order_tokens`, `public.email_delivery_idempotency`, the `merch_orders` / `merch_refunds` reconciliation columns, `merch_orders_monotonic_state_guard`, and all 13 `service_role`-only `SECURITY DEFINER` checkout and durable refund functions are live.

3. **Run the redacted rollout preflight check and Stripe refund webhook subscription audit** (logs only boolean readiness, secret source, 12-char SHA-256 fingerprint prefixes, and endpoint event coverage—never raw secret values):

   ```sh
   npm run check:merch-rollout -- --env-file /etc/3fp/production.env --env-file-only
   # Live Postgres schema, trigger, pg_proc ACL, and Stripe platform + Connect refund webhook subscription verification across both migrations:
   npm run check:merch-rollout -- --env-file /etc/3fp/production.env --env-file-only --db-url "$SUPABASE_DB_URL" --verify-stripe-webhooks
   # Standalone read-only Stripe refund webhook subscription audit (verifies refund.created, refund.updated, refund.failed, charge.refund.updated, and charge.refunded):
   set -a && . /etc/3fp/production.env && set +a && npm run check:stripe-webhooks
   ```

4. **Recreate `3fp-web` and verify Stripe Connect test-mode checkout + refund webhook replay recovery**:
   - Recreate the container (`docker compose -f ops/farin/compose.yaml up -d`) so the new `production.env` secret is loaded.
   - Complete a Stripe test-mode inline Payment Element checkout (and/or hosted Checkout Session fallback) and confirm `/merch/confirmation?token=mgt_...` resolves with `cache-control: private, no-store`.
   - Verify connected-account webhook delivery (`payment_intent.succeeded`, `checkout.session.completed`, `refund.created` / `refund.updated` / `refund.failed` / `charge.refund.updated` / `charge.refunded`) returns `200` and that any webhook queued during pre-secret/pre-migration rollout skew replays cleanly with a single tokenized receipt/refund email and single Printful fulfillment submission.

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

When `/etc/3fp/production.env` defines a non-empty `SUPABASE_SERVICE_ROLE_KEY`, `ops/farin/deploy-release.sh` automatically streams `/etc/3fp/build.env` and `/etc/3fp/production.env` (separated by a newline) over `stdin` (`--env-file -`) into `scripts/publish-3fp-site.mjs` against the built `3fp-road-id:farin` image on `supabase_default` after `verify_health` succeeds so the stored `public.group_site_configs` row for `3-feet-please` stays synchronized with `src/lib/microsites/threeFeetPlease.js`. If microsite synchronization fails, `ops/farin/deploy-release.sh` triggers `rollback` before updating `last-successful-commit` and fails the deployment. To run the same sync manually after an out-of-band `docker compose` rebuild or locally against `.env`:

```sh
# Locally (or with explicit env files):
npm run publish:3fp-site -- -- --env-file /etc/3fp/build.env --env-file /etc/3fp/production.env

# On Farin without host node_modules:
{ cat /etc/3fp/build.env; printf '\n'; cat /etc/3fp/production.env; } | \
  docker run --rm -i --network supabase_default \
  -v /opt/3fp-farin-release/scripts:/app/scripts:ro \
  -v /opt/3fp-farin-release/src:/app/src:ro \
  --entrypoint node 3fp-road-id:farin -- /app/scripts/publish-3fp-site.mjs --env-file -
```

The Caddy route is in `Caddyfile.fragment`. **Header ownership (consolidated across `#154`, `#170`, `#190`, and Wazi `#561`)**: SvelteKit (`src/hooks.server.js`, via `applySecurityAndFramingHeaders` and `isEmbeddableWidgetFramePath` in `src/lib/server/securityHeaders.js`) is the single owner of shared response security headers (`x-content-type-options`, `referrer-policy`, `permissions-policy`, `x-dns-prefetch-control`, `x-permitted-cross-domain-policies`, and `strict-transport-security`) and route-specific framing headers across both `3fp.org` and `www.3fp.org`. Only widget-frame paths (`/ride/widget/frame` and `/ride/widget/frame/*`) omit `x-frame-options` and emit `content-security-policy: frame-ancestors *` for cross-origin embeds; all ordinary routes, sibling prefixes, and short-code redirects (`/`, `/api/health`, `/ride/widget`, `/ride/widget/framework`, `/3feetpls`, etc.) enforce `x-frame-options: SAMEORIGIN` and `content-security-policy: frame-ancestors 'self'`. `Caddyfile.fragment` intentionally omits `import security_headers` and any Caddy-level `@widget_frame` / `X-Frame-Options` / `frame-ancestors` directives so Caddy handles only `access_log`, Cloudflare DNS-01 TLS, and `reverse_proxy 3fp-web:3000` (with `header_up X-Real-IP {client_ip}`) without duplicating headers or splitting framing logic between proxy and app.

**Stateless widget contract & `?wid=` transition inventory (`#170` + `#190`)**:

- **Stateless URLs**: `/ride/widget` generates bounded base64url `?c=` tokens (`MAX_COMPACT_WIDGET_CONFIG_BYTES = 12 * 1024`, strict field-type validation, lossless up to 50 × 120-char excluded ride slugs) while `/ride/widget/frame` accepts both `?c=` tokens and readable query parameters (`org`, `location`, `city`, `state`, `near`, `radius`, `lat`, `lng`, `tab`, `theme`, `density`, `height`/`h`, `filters`, `add`, `prefixCity`, `difficultyColors`, `exclude`, `host_scope`, `group_ids`).
- **In-repo & microsite inventory**: `0` first-party templates, static pages, or microsites use `?wid=`. Club microsites (`src/routes/[siteSlug]/+page.svelte`) read widget settings from `public.group_site_configs` (`ride_widget_config`, `ride_widget_host_scope`, `ride_widget_group_ids`) and construct stateless query URLs via `buildRideWidgetSearchParams(...)`, requiring zero migration.
- **Database & API retirement**: `public.ride_widget_configs` was already removed from active migrations in `497decf8`. `POST /api/ride-widgets` and `GET /api/ride-widgets/[id]` return `HTTP 410 Gone` (`code: 'WIDGET_STORAGE_GONE'`, `builderPath: '/ride/widget'`).
- **External `?wid=` embeds (fail-closed recovery)**: Any remaining third-party `<iframe>` pointing to `/ride/widget/frame?wid=<uuid>` fails closed (`0` rides leaked) and renders an accessible recovery notice (`Saved widget link retired`) with an **Open builder** CTA (`/ride/widget`) so site owners can copy a replacement stateless `?c=` snippet in one click. Invalid/oversized `?c=` tokens and unresolved radius queries likewise fail closed with an **Open builder** CTA.

**Host-side Caddy gate (an application deploy does not apply `/root/wazi2/ops/Caddyfile` changes)**: Automatic or manual `3fp-web` deploys only rebuild and recreate the app container—they never edit or reload Farin's host Caddy configuration. Farin Caddy is running the merged Wazi `#561` configuration matching `ops/farin/Caddyfile.fragment` across both `3fp.org` and `www.3fp.org`. Note that Farin's host `(security_headers)` snippet for other sites emits `x-frame-options: SAMEORIGIN`, `x-content-type-options: nosniff`, `referrer-policy: strict-origin-when-cross-origin`, and `strict-transport-security: max-age=31536000` without `permissions-policy`, so checking `permissions-policy` alone will not detect an un-reloaded `/root/wazi2/ops/Caddyfile`. On every `main` push, `ops/farin/deploy-release.sh` runs both Stage 1 direct-container checks (over `supabase_default` via `--connect-url` and `--check-container 3fp-web`, rolling back on container regressions) and bounded-retry Stage 2 public checks (`ops/farin/verify-host-headers.sh https://3fp.org https://www.3fp.org` and `ops/farin/verify-farin-ingress.sh https://3fp.org https://www.3fp.org --origin-ip 45.142.194.24 --skip-header-matrix`) **before** promoting `last-successful-commit`, and `deploy-farin` additionally runs those external checks from GitHub Actions on both newly deployed commits and live-commit re-runs (omitting `--check-container` outside Farin and omitting `--verify-rate-limit` so consecutive `main` deploys do not exhaust the 10-minute rate-limit bucket; public Cloudflare edge probes omit `CF-Connecting-IP` to avoid Cloudflare HTTP 403 Error 1000 while `--origin-ip` and `--connect-url` continue testing `CF-Connecting-IP` spoofing). Whenever `/root/wazi2/ops/Caddyfile` is changed on `45.142.194.24`, keep **only** the `3fp.org, www.3fp.org` block aligned with `ops/farin/Caddyfile.fragment` (leaving other hosts and global `(security_headers)` / `(access_log)` snippets unchanged), validate and reload Caddy after confirming `3fp-web` is healthy, and run `ops/farin/verify-host-headers.sh` and `ops/farin/verify-farin-ingress.sh` after deploy to verify exact status codes, redirect `Location` headers, framing/security headers, and ingress anti-spoofing on **both** `3fp.org` and `www.3fp.org`:

```sh
docker compose -f /root/wazi2/ops/compose.yaml exec caddy caddy validate --config /etc/caddy/Caddyfile
docker compose -f /root/wazi2/ops/compose.yaml exec caddy caddy reload --config /etc/caddy/Caddyfile
ops/farin/verify-host-headers.sh https://3fp.org https://www.3fp.org
ops/farin/verify-farin-ingress.sh https://3fp.org https://www.3fp.org --origin-ip 45.142.194.24 --check-container 3fp-web --verify-rate-limit
```

Caddy obtains and renews a public certificate with the Cloudflare DNS-01 challenge, so the records can stay proxied.

Farin's host Caddyfile trusts Cloudflare's published IPv4 and IPv6 proxy ranges, with strict `X-Forwarded-For` parsing, so proxied requests retain the visitor IP. Refresh those static ranges (and `CLOUDFLARE_PROXY_CIDRS` in `src/lib/server/security.js` or runtime `TRUSTED_PROXY_CIDRS`) if Cloudflare changes its published list. `compose.yaml` sets `ADDRESS_HEADER=x-forwarded-for` and `XFF_DEPTH=2` so `@sveltejs/adapter-node` extracts the verified visitor IP across the two-hop Cloudflare and Caddy proxy chain automatically on container rollout, while `Caddyfile.fragment` sets `header_up X-Real-IP {client_ip}` so Caddy also forwards its verified client IP directly (including single-hop requests to Caddy). Server-side rate limiting and geolocation (`resolveClientAddress` and `hasTrustedProxyHeaders` in `src/lib/server/security.js`) only honor proxy headers when the direct TCP peer is a private proxy IP and validate multi-hop `X-Forwarded-For` chains from the right across trusted Cloudflare/private proxy hops—stopping at the direct Caddy peer if an untrusted caller bypasses Cloudflare and keeping loopback health probes (`http://127.0.0.1:3000/api/health`) working without forwarded headers. The `3fp.org` and `www.3fp.org` Caddy site uses `tls { dns cloudflare {env.CLOUDFLARE_3FP_API_TOKEN} }`. Set `CLOUDFLARE_3FP_API_TOKEN` in `/root/wazi2/ops/.env` using a token scoped only to the `3fp.org` zone with `Zone:Zone:Read` and `Zone:DNS:Edit`; the existing Farin token remains separate for its other zones. Caddy renews the certificate automatically using DNS-01 while Cloudflare proxying stays enabled. Cloudflare's SSL/TLS mode for this zone is set to **Full (strict)**, which validates Caddy's origin certificate.

Cloudflare's free-plan settings use Always Use HTTPS, HTTP/2 to visitors and the origin, HTTP/3, TLS 1.3, and Early Hints. Enable Cloudflare's **Add visitor location headers** Managed Transform (alongside default IP Geolocation) on the `3fp.org` zone so edge requests include `CF-IPCountry`, `CF-Region-Code`, `CF-IPCity`, `CF-IPLatitude`, and `CF-IPLongitude`; Caddy forwards these headers upstream so `/api/location/region` and visitor proximity resolve US states directly at the edge without external `ipapi.co` lookups. Early Hints is ready for preload/preconnect `Link` headers; current responses do not emit those hints yet. The `Cache immutable image proxy responses` Cache Rule applies only to `GET /api/media/image` on `3fp.org` and `www.3fp.org`, marks responses eligible, and respects the endpoint's one-year immutable cache headers. Keep application HTML and authenticated API responses dynamic; they return `private, no-store`. SvelteKit's content-hashed assets and static report files are already cached at Cloudflare; report PDFs and images honor their four-hour origin TTL. Smart Tiered Cache and the image optimization add-ons require a paid feature on this account and remain off.

Do not change public DNS until the Farin app and Caddy route have both been checked. The database remains the hosted Supabase project; this deployment must not point the app at the Supabase containers on Farin. Apply new `supabase/migrations/` changes (including `20261202235500_serialize_donation_payment_intent_mutations.sql`) to the hosted Supabase project before cutting over new application containers: while Farin enforces a single `3fp-web` container process in steady state (`container_name: 3fp-web` in `ops/farin/compose.yaml`, serialized by `/run/lock/3fp-farin-release-deploy.lock`), donation `PaymentIntent` updates (`POST /api/donations/update-payment-intent`) and finalizations (`/donate/success` and `POST /api/stripe/webhook`) also coordinate across server processes via PostgreSQL row-level leases (`claim_donation_payment_intent_lease` / `renew_donation_payment_intent_lease` / `release_donation_payment_intent_lease`) and monotonic `payment_intent_update_revision` fencing (`commit_donation_payment_intent_update` / `commit_donation_payment_intent_finalization`) on `public.donations`, preventing overlapping container cutovers, dual-origin migrations, or multi-instance runtimes from interleaving stale Stripe/DB writes or duplicate confirmation emails.

## Scheduled work

The app has no `vercel.json` cron configuration. Existing scheduled API calls are defined by migrations in the hosted Supabase project's `pg_cron`; they continue to call the existing `https://3fp.org` origin after a DNS cutover. Keep `CRON_SECRET` in the runtime environment and verify the hosted schedules before cutover.

## Automatic deployment

The GitHub Actions CI workflow runs on pull requests and pushes to `main`, including a cached Buildx build of the Farin Dockerfile stages (loading a cached `@sha256`-pinned `moby/buildkit` archive into `docker buildx create --driver docker-container --driver-opt`, seeding `/root/.npm/_cacache` via `--build-context "npm_seed=${HOME}/.npm"`, and keying `farin-buildx-cache` on `ops/farin/Dockerfile`, `.dockerignore`, `package-lock.json`, and `.npmrc`) with a mode `0600` placeholder secret and the staged read-only Node server smoke tests in the `build` job. Top-level workflow permissions remain `contents: read` (keeping `verify`, `build`, and `tests` read-only with zero secrets). On `refs/heads/main` pushes after `verify`, `build`, and `tests` pass, a dedicated `attest-release` job (job-scoped `contents: read`, `id-token: write`, and `attestations: write`) builds a deterministic canonical release manifest via `scripts/build-farin-release-manifest.mjs` (binding `github.sha`, `github.sha^{tree}`, and SHA-256 digests of `ops/farin/Dockerfile`, `ops/farin/compose.yaml`, `ops/farin/deploy-release.sh`, and `package-lock.json`) and signs a SLSA build provenance attestation with SHA-pinned `actions/attest-build-provenance`. `deploy-farin` depends on `[verify, build, tests, attest-release]` and runs in per-run concurrency group `farin-production-deploy-${{ github.run_id }}` (`cancel-in-progress: false`, `timeout-minutes: 35`) within the `production` GitHub environment (`url: https://3fp.org`) to deploy only pushes to `refs/heads/main`, sending `DEPLOY_REF`, `DEPLOY_SHA`, and `MANIFEST_SHA256` over SSH `stdin`. Per-run concurrency prevents GitHub Actions' single-slot pending queue from cancelling intermediate or tip `main` runs when pull requests merge back to back or finish `tests` out of order, while Farin serializes queued SSH sessions (`ServerAliveInterval=30`, `ServerAliveCountMax=65`) on its host lock. Configure the `production` GitHub environment to restrict deployment branches to `main` without required reviewers so pushes to `main` deploy automatically after CI while unreviewed pull request branches cannot access `FARIN_DEPLOY_KEY`. Publishing a GitHub Release or tag does not trigger CI or deploy to Farin. Farin (`45.142.194.24`) accepts a dedicated SSH key restricted in `/var/lib/3fp-deploy/.ssh/authorized_keys` and `/etc/sudoers.d/3fp-deploy` to zero-argument runs of `/usr/local/sbin/deploy-3fp-release` (installed from `ops/farin/deploy-release.sh`) and requires GitHub CLI (`gh` 2.106.1 or newer with local bundle, source ref, and source digest verification support) on `root`'s `PATH` so the gatekeeper can verify CI provenance attestations for `sgerner/3fp-road-id`. Store the matching private key only as the `production` environment Actions secret `FARIN_DEPLOY_KEY` (when migrating from a repository secret, create the `main`-restricted `production` environment and add `FARIN_DEPLOY_KEY` to `production` **before** merging `.github/workflows/ci.yml`, keep the repository-level `FARIN_DEPLOY_KEY` secret until one post-merge `deploy-farin` run on `main` succeeds, and then delete the repository secret—rotating `3fp-deploy` via `ops/farin/install-deployer.sh` if needed). After `ssh -T 3fp-deploy@45.142.194.24` finishes, `deploy-farin` runs bounded-retry external checks from the checked-out repository (`ops/farin/verify-host-headers.sh https://3fp.org https://www.3fp.org` and `ops/farin/verify-farin-ingress.sh https://3fp.org https://www.3fp.org --origin-ip 45.142.194.24 --skip-header-matrix`) whenever SSH output contains `Deployed refs/heads/main at` or `Commit <SHA> is already deployed.` (so re-running a failed `deploy-farin` job on the live commit still re-verifies production, while superseded ancestor runs printing `Skipping commit <SHA>` skip external checks and exit `0` cleanly), confirming dual-host headers, Cloudflare edge attribution, and direct-to-Caddy `--origin-ip` spoof rejection while leaving `ops/farin/deploy-release.sh`, `/var/lib/3fp-deploy/.ssh/authorized_keys`, and any healthy `3fp-web` container untouched on external Caddy or Cloudflare errors.

`/usr/local/sbin/deploy-3fp-release` acts as a minimal root gatekeeper: it accepts only `refs/heads/main` (rejecting `refs/tags/*` and any other ref with exit code `2`), validates the 40-char commit SHA and 64-char `MANIFEST_SHA256` digest and single-line signed attestation bundle on `stdin` (exiting `2` on invalid input), waits up to 1800 seconds (`readonly lock_wait_seconds=1800`) on `/run/lock/3fp-farin-release-deploy.lock` so multi-commit bursts queue cleanly on `flock` without timing out across 4–9 minute builds, fetches `refs/heads/main` without tags (`--no-tags`), verifies that the CI-checked commit is an ancestor of `FETCH_HEAD`, recomputes the canonical release manifest directly from Git objects of `expected_commit` via `git rev-parse` and `git show` (before checking out any files or executing repository code as `root`), confirms its SHA-256 equals `MANIFEST_SHA256`, verifies the GitHub provenance attestation with `gh attestation verify --bundle <bundle-file> --repo sgerner/3fp-road-id --signer-workflow sgerner/3fp-road-id/.github/workflows/ci.yml --source-ref refs/heads/main --source-digest <expected-commit>` (aborting non-zero before touching `/opt/3fp-farin-release` or `3fp-web` if the digest mismatches or the attestation is missing/invalid), enforces fast-forward progression from `/var/lib/3fp-farin-release-deploy/last-successful-commit` (aborting if `refs/heads/main` was rewound or diverged), skips with status `0` when `last-successful-commit` already equals or descends from that commit (so slower older CI runs exit cleanly after a faster tip run deploys), checks out the exact verified commit in a clean `/opt/3fp-farin-release` instead of the floating branch tip (allowing pull requests to merge back to back without manual spacing and recording each healthy intermediate commit in `last-successful-commit`), and delegates post-checkout work via `exec /usr/bin/bash /opt/3fp-farin-release/ops/farin/deploy-release.sh --post-checkout "$deploy_ref" "$target_commit" "$expected_manifest_sha256"` with the `flock` descriptor open. Subsequent `main` updates to `--post-checkout` (committed rollback lineage checks against `org.opencontainers.image.revision`, Compose build/up, waiting for the container TCP health check and retrying both local `http://127.0.0.1:3000/api/health` and public `https://3fp.org/api/health` across brief container and Caddy cutover windows, Stage 1 direct-container verification via `ops/farin/verify-host-headers.sh --connect-url ...` and `ops/farin/verify-farin-ingress.sh --connect-url ... --check-container 3fp-web --skip-header-matrix`, `EXIT`/`HUP`/`INT`/`TERM` rollback protection, image/cache pruning, duplicate `permissions-policy` header checks, `3-feet-please` microsite synchronization, and bounded-retry Stage 2 public dual-host header and ingress verification before `last-successful-commit` promotion) take effect on that same deploy without manual host copies. If cutover, Stage 1 container verification, microsite synchronization, or state commit fails or is interrupted (for example, by an SSH disconnect or CI timeout, including during Stage 2 retry sleeps) before updating `last-successful-commit`, `rollback()` restores `last-successful-commit` (including the latest healthy intermediate commit in a burst), the previous git checkout, and the previous committed image, rechecks container health and `/api/health` (or removes the unverified `3fp-web` container when no previous image exists), and exits non-zero. If `https://3fp.org/api/health` returns duplicate `permissions-policy` headers or Stage 2 public header/ingress verification fails after Stage 1 passes, `--post-checkout` leaves `3fp-web` running without rollback, preserves `last-successful-commit` and `3fp-road-id:rollback`, and exits `1` with a Caddy/Cloudflare remediation message so operators can fix host proxy routing and re-run the deploy cleanly.

Before each build, `--post-checkout` matches `org.opencontainers.image.revision` on `3fp-web` against `last-successful-commit` (falling back to `3fp-road-id:rollback` when `3fp-web` runs an uncommitted image from an unpromoted Stage 2 failure) and tags the committed running image as `3fp-road-id:rollback` so Farin retains only the active `3fp-road-id:farin` image and one `3fp-road-id:rollback` image, then passes `GIT_COMMIT="$target_commit"`, a UTC `BUILD_CREATED` timestamp (`date -u +'%Y-%m-%dT%H:%M:%SZ'`), and `MANIFEST_SHA256="$manifest_sha256"` through `ops/farin/compose.yaml` (`build.args`, defaulting to `unknown` for manual runs) into `ops/farin/Dockerfile`. `ops/farin/Dockerfile` pins `docker/dockerfile:1.7` and all four `node:24-bookworm-slim` stages (`npm_seed`, `npm_manifest`, `build`, and `runtime`, each labeled `org.3fp.service="web"`) to verified multi-arch `@sha256` digests, strips non-lifecycle scripts from `package.json` in `npm_manifest` before `npm ci` (with an optional `npm_seed` bind mount so Farin deploys work without `--build-context` flags while CI seeds `/root/.npm/_cacache` from `~/.npm`), copies the unmodified `package.json` after `npm ci` so `npm run build` and `runtime` ship exact metadata, and declares `ARG GIT_COMMIT`, `ARG BUILD_CREATED`, `ARG MANIFEST_SHA256`, `org.opencontainers.image.{source,revision,created,base.name,base.digest}`, and `org.3fp.release.manifest_sha256` after `COPY --from=build` on the `runtime` stage so both `3fp-road-id:farin` and `3fp-road-id:rollback` carry exact provenance metadata without invalidating cached `npm ci` or `npm run build` layers. After health checks, Stage 1 container checks, microsite sync, and Stage 2 public checks pass and `last-successful-commit` is atomically updated, the script removes any retired rollback image, prunes dangling images carrying `org.3fp.service=web` (`docker image prune --force --filter label=org.3fp.service=web`), and caps BuildKit cache at `4gb` (`docker buildx prune --force --max-used-space=4gb`, falling back to `docker builder prune --force --keep-storage=4gb`) without affecting `/root/wazi2` Caddy, `supabase_default`, or other unlabeled host images. On a failed or interrupted deploy, `rollback()` restores `3fp-road-id:farin` and any prior `3fp-road-id:rollback` tag, removes the failed build image, and runs the same non-fatal cleanup before exiting.

To roll back a bad production change, open a revert pull request against `main` and squash-merge it after CI passes so the rollback deploys as a fast-forward commit on `main`.

Bootstrap `3fp-deploy` and install the gatekeeper on a new host as `root` (empty `stdin` without `--refresh-script` exits `2` with an error on `stderr`):

```sh
sudo /opt/3fp-farin-release/ops/farin/install-deployer.sh < deploy-public-key.pub
```

Before refreshing the gatekeeper on `45.142.194.24`, install GitHub CLI 2.106.1 or newer on root's `PATH`. CI sends the signed bundle with the manifest digest. The gatekeeper validates the bundle locally and can fetch public trust material without GitHub credentials.

If the Caddy block needs changes, update `ops/Caddyfile` in Wazi2 to match `ops/farin/Caddyfile.fragment` for `3fp.org, www.3fp.org`. Validate the complete Caddy configuration with the deployed image and deploy through Wazi2 before refreshing the gatekeeper. Verify both public health endpoints and their response headers. Back up the installed gatekeeper, then refresh it while preserving `/var/lib/3fp-deploy/.ssh/authorized_keys`.

```sh
sudo flock -n /run/lock/3fp-farin-release-deploy.lock \
  /opt/3fp-farin-release/ops/farin/install-deployer.sh --refresh-script /path/to/verified/deploy-release.sh
```

Verify workflow, release manifest builder, Supabase Auth email templates/Compose overrides, proxy/header coordination, and deployment script changes locally (requires `shellcheck`—for example `brew install shellcheck` on macOS or `sudo apt-get install shellcheck` on Ubuntu/Debian—plus Docker with `docker compose` and `docker buildx`):

```sh
bash -n ops/farin/deploy-release.sh ops/farin/install-deployer.sh ops/farin/test-deployer.sh ops/farin/verify-farin-ingress.sh ops/farin/verify-host-headers.sh
shellcheck ops/farin/deploy-release.sh ops/farin/install-deployer.sh ops/farin/test-deployer.sh ops/farin/verify-farin-ingress.sh ops/farin/verify-host-headers.sh
node scripts/build-farin-release-manifest.mjs --print-sha256
npm run check
npm run check:farin
npm run test:farin
DEPLOY_TARGET=node npm run build && npm run test:node-server
ops/farin/verify-host-headers.sh https://3fp.org https://www.3fp.org
ops/farin/verify-farin-ingress.sh https://3fp.org https://www.3fp.org --origin-ip 45.142.194.24 --skip-header-matrix
node --test src/lib/server/farinDeploy.test.js src/lib/server/farinDeployRelease.test.js src/lib/server/farinDeployRetention.test.js src/lib/server/farinDockerfile.test.js src/lib/server/rideWidget.test.js src/lib/server/security.test.js src/lib/server/locationRegion.test.js
npm test
```
