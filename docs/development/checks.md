# Checks, tests, and CI

Detail behind the short rules in `AGENTS.md`. Use Node 24 (`package.json` engines); on this machine `~/.nvm/versions/node/v24.*` works when the default Node is newer.

## Required before committing

Run all of these (CI runs the same checks):

- `npm run audit` (`npm audit --omit=dev`, shipped runtime dependencies). `npm run audit:all` audits the full dependency tree locally.
- `npm run lint` (`npm run check:migrations`, `npm run lint:prettier`, `npm run lint:js`, `npm run lint:svelte`).
- `npm run check` (syncs SvelteKit types, then `svelte-check`).
- `npm run check:farin` and `npm run test:farin` (Farin deploy tooling; no `/etc/3fp/` files needed).
- `npm test` (all of `src/**/*.test.js`).

One-time setup:

- Install `shellcheck` (`brew install shellcheck` on macOS, `sudo apt-get install shellcheck` on Ubuntu/Debian) and Docker (`docker compose` and `docker buildx`) for `npm run check:farin` and `npm test`.
- Run `npx playwright install chromium --only-shell` before `npm test` or `npm run test:browser` so mobile layout checks use the pinned Playwright headless shell.

## Test tiers

`scripts/run-test-tier.mjs` partitions `src/**/*.test.js` into isolated, concurrency-capped phases. Use them for targeted local runs; full `npm test` is still required before committing.

- `npm run test:unit` (`--test-concurrency=4`).
- `npm run test:browser` (`--test-concurrency=1`). Reproduce one CI shard with `node scripts/run-test-tier.mjs browser --shard=2/4 --test-concurrency=1`, or list its members with `--shard=<index>/<total> --list`.
- `npm run test:integration` (`database` phase, `--test-concurrency=2`).
- `node scripts/run-test-tier.mjs webhook` isolates the CI live HTTP `webhook` phase to `groupAccountingWebhook.test.js` and `groupSiteDomains.test.js`.
- `npm run test:stripe-webhook` wraps all six `/api/stripe/webhook` suites (`groupAccountingWebhook.test.js`, `groupSiteDomains.test.js`, `memberships.test.js`, `merch.test.js`, `merchCheckoutAndOrders.test.js`, and `merchConnect3dsAndWebhook.test.js`) in `scripts/with-webhook-test-server.mjs` against distinct `STRIPE_WEBHOOK_SECRET` (`ACCOUNTING_TEST_WEBHOOK_SECRET`) and `STRIPE_CONNECT_WEBHOOK_SECRET` (`ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET`) signing secrets. Run it for Stripe, Connect, or accounting webhook changes.

## Extra checks by change type

- Production build, server startup, or server dependency changes: run `DEPLOY_TARGET=node npm run build` (add `PUBLIC_SUPABASE_URL=https://ci-placeholder.supabase.co PUBLIC_SUPABASE_ANON_KEY=ci-placeholder` when `.env` is absent), then `npm run test:server-sanitizer` and `npm run test:node-server`. `test:node-server` (`scripts/with-staged-node-runtime.mjs`) copies `build/`, `package.json`, `.dockerignore`-filtered read-only `docs/3ftwiki/`, and `npm prune --omit=dev --no-audit --no-fund` `node_modules/` (without `node_modules/.vite`) into a temporary mode `0555` directory outside the checkout, then runs `scripts/test-node-server.mjs` and `scripts/test-node-membership-handoff.mjs` on `127.0.0.1` without Docker.
- `ops/farin/Dockerfile` or `.dockerignore` edits: also run `docker buildx build --file ops/farin/Dockerfile --target runtime --output type=cacheonly --secret id=production_env,src=<mode-0600-placeholder-env> .`, matching CI's `build` job.
- `ops/farin/` or workflow changes: also run `bash -n` and `shellcheck` on `ops/farin/deploy-release.sh ops/farin/install-deployer.sh ops/farin/test-deployer.sh ops/farin/verify-farin-ingress.sh ops/farin/verify-host-headers.sh`, and `node --test src/lib/server/farinDockerfile.test.js src/lib/server/farinDeploy.test.js src/lib/server/farinDeployRetention.test.js src/lib/server/farinDeployRelease.test.js src/lib/server/locationRegion.test.js` (all included in `npm test`). When verifying live ingress, run `ops/farin/verify-host-headers.sh https://3fp.org https://www.3fp.org` and `ops/farin/verify-farin-ingress.sh https://3fp.org https://www.3fp.org --origin-ip 45.142.194.24 --skip-header-matrix`.
- Supabase migrations, triggers, RPC grants, or RLS: see [Local Supabase](#local-supabase).

## Invariants for `.github/workflows/` and `ops/farin/`

`npm run check:farin` enforces these (also repository-wide `bash -n` and `shellcheck -s bash` on tracked `.sh` files and workflow `run:` blocks):

- `# syntax=` and every `FROM` in `ops/farin/Dockerfile` (`npm_seed`, `npm_manifest`, `build`, `runtime`, each labeled `org.3fp.service="web"`) are pinned to `@sha256` digests.
- Dockerfile layout: normalized `package.json` manifest isolation with optional `npm_seed` cache seeding before `npm ci`; unmodified `package.json` copied before `npm run build`; `ARG PUBLIC_ENV_SHA256=unknown` before `RUN --mount=type=secret` on `build`; post-`COPY` `org.opencontainers.image.*` and `org.3fp.release.manifest_sha256` labels on `runtime`.
- `TURNSTILE_ENABLED` and `TURNSTILE_SECRET_KEY` stay dynamic in `src/env.ts` and `/etc/3fp/production.env`.
- CI's `build` job stays pinned to a cached `@sha256` `moby/buildkit` archive with `--driver-opt` and `--build-context "npm_seed=${HOME}/.npm"`.
- Every external `uses:` action in `.github/workflows/*.yml` is pinned to a 40-character commit SHA (`@sha256` digests on `docker://` actions), and every `actions/checkout` step sets `persist-credentials: false`.
- `ops/farin/supabase-auth/docker-compose.override.yml` `image:` entries are pinned to `@sha256` digests, or use a tracked `build:` Dockerfile with pinned `@sha256` `FROM` stages.

## How the static checks run

- `npm run lint` runs `check:migrations`, caches Prettier in `.cache/prettier` and script ESLint in `.cache/eslint`, and runs type-aware `lint:svelte` uncached.
- `npm run lint` (`lint:js` and `lint:svelte`), `npm run check`, and `npm run check:ci` fail on warnings (`--max-warnings=0` and `--fail-on-warnings`); `npm run check:watch` stays non-failing for interactive editing.
- `check`, `check:ci`, `check:watch`, and `lint:svelte` invoke `node --max-old-space-size=4096` directly on `./node_modules/svelte-check/bin/svelte-check` and `./node_modules/eslint/bin/eslint.js`. That sets 4,096 MiB V8 heap limits per process on Node 24 (8,192 MiB combined in CI `verify`) without setting global `NODE_OPTIONS` for `npm test` workers.
- `npm ci` / `npm run prepare` sets local `core.hooksPath` to `.githooks` when `.git` exists without a custom override (it exits cleanly without `.git`, as in Docker builds).
- `.githooks/pre-commit` delegates to `scripts/run-git-hook.mjs`, which validates an isolated Git index snapshot with staged Prettier (`--ignore-unknown`), ESLint (`--max-warnings=0`, 4,096 MiB V8 heap limit for staged `.svelte*` files), conditional `check:migrations`, and conditional `check:farin` for Farin, workflow, shell, and hook paths.
- On non-delete pushes, `.githooks/pre-push` runs `npm run check`, `npm run check:migrations`, conditional `npm run check:farin` for those same paths, and conditional `npm run test:farin` for `.dockerignore` and `ops/farin/`.

## CI jobs

- `verify` runs `npm run check:migrations`, `npm run lint:prettier`, and `npm run lint:js` first, then `npm run lint:svelte` and `npm run check:ci` in parallel after `npm ci`, alongside `npm run check:farin` and `npm run test:farin`. `check:farin`, `test:farin`, and `test:node-server` use temporary placeholders or isolated namespaces and work without `/etc/3fp/` files.
- `build` builds the Farin Dockerfile stages with Buildx and runs the staged Node server smoke tests.
- Three parallel test jobs: `tests-unit` (`npm run test:unit`); a 4-shard matrix `tests-browser` (`strategy.fail-fast: false`, cached Playwright Chromium headless shell and OS package setup, then `node scripts/run-test-tier.mjs browser --shard="${BROWSER_SHARD}/4" --test-concurrency=1`); and `tests-db` (cached local Supabase startup via `node scripts/test-db.mjs --start-only`, an `if: failure()` step printing `docker ps -a` and `docker logs` for `3fp-road-id` containers, then `npm run test:db -- --skip-reset`, `npm run test:integration`, and `node scripts/with-webhook-test-server.mjs node scripts/run-test-tier.mjs webhook --test-concurrency=2`, with `ACCOUNTING_TEST_DATABASE_URL` scoped only to those four post-Supabase steps).
- A lightweight `tests` gate job (`needs: [tests-unit, tests-browser, tests-db]`, `if: ${{ !cancelled() }}`) fails unless all three upstream jobs report `success`, so GitHub Ruleset `27614384` and `deploy-farin` keep gating on the single `tests` check.
- Pushes to `main` additionally run `attest-release`, `deploy-farin`, and the `main-red` issue jobs; see `ops/farin/README.md`.

## Writing tests

- Tests that spawn scripts reading CI event variables (for example `scripts/check-supabase-migrations.mjs`) must pass `env: withoutCiEventEnv()` from `src/lib/server/testSupport/ciEventEnv.js` so they behave the same locally, on pull requests, and on pushes to `main`. Never mutate `process.env`.
- Stubs of external tools (`gh`, `docker`, `git`, and so on) must enforce the real tool's constraints (required flags, minimum versions, argument forms). A stub that accepts input the real tool rejects lets a test pass while production fails.

## Supabase migrations

Every file in `supabase/migrations/` must match `^\d{14}_[a-z0-9_]+\.sql$` with a valid, unique 14-digit UTC calendar timestamp prefix (`YYYYMMDDHHMMSS`).

- A new migration must sort strictly after the maximum 14-digit version on `main`.
- A branch that modifies `supabase/migrations/` must be up to date with the base ref (`mergeBaseSha === resolvedBase.sha`). Diverged branches with zero changes in `supabase/migrations/` still pass.
- Migrations already on `main` are immutable: never edit, rename, or delete them; add a new forward migration.
- Recovery exception: if the immediate `main` tip commit (`resolvedBase`, not present in `resolvedBase~1`) introduced a migration that breaks the version rules (out-of-order, duplicate, or invalid), a recovery pull request may either forward-rename (`git mv`) that tip file to a prefix strictly after `maxBaseVersion` without changing its SQL, or delete it cleanly via `git revert`. Every migration in `resolvedBase~1` stays strictly immutable.

`npm run check:migrations` enforces these rules statically (it also runs in `npm run lint` and CI `verify`). It compares against:

- `--base-ref` when given;
- on `GITHUB_EVENT_NAME=push`: `GITHUB_EVENT_BEFORE`, falling back to `HEAD~1` when it is all-zero or unset (never `main`; self-comparisons against `HEAD` are rejected);
- otherwise `origin/${GITHUB_BASE_REF}`, `origin/main`, or `main`.

In CI `verify`, `pull_request` runs unshallow commit/tree ancestry with `--filter=blob:none` while fetching `origin/${GITHUB_BASE_REF}` so `git merge-base` resolves accurately. `push` runs deepen `HEAD` by two commits (`--deepen=2` and `--depth=2`) with `--filter=blob:none` and fetch non-zero `GITHUB_EVENT_BEFORE` SHAs so `resolvedBase~1` is available.

Hosted Supabase is not migrated by the Farin deploy. Apply forward migrations to production before merging code that needs them (see `ops/farin/README.md`).

## Local Supabase

For Supabase migrations, triggers, RPC grants, or RLS changes, install Docker and PostgreSQL `psql` locally and use the pinned `supabase` CLI from `devDependencies` (configured in `supabase/config.toml` for PostgreSQL 17 on `127.0.0.1:54322`):

- Boot the minimal local Supabase stack (stages `supabase/tests/baseline_pre_2025_schema.sql` plus `supabase/migrations/` in `.cache/supabase-local` without polluting `supabase/migrations/`, retries startup up to 3 attempts with `supabase stop --no-backup` cleanup, `--debug` on retries, and `docker ps`/`docker logs` diagnostics on failure, and verifies API readiness via `resolveLocalSupabaseApiStatus` so partial stacks where port `54322` responds while Kong on port `54321` fails are stopped and restarted): `node scripts/test-db.mjs --start-only`
- Run isolated PostgreSQL database suites (`ACCOUNTING_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npm run test:integration`) or full Node unit, browser, accounting, Road ID, group search, and Stripe ownership database tests against local Supabase: `ACCOUNTING_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npm test`
- Run all Supabase migrations and SQL suites (`baseline_safety.sql`, `ride_rsvp_privacy.sql`, `event_host_group_authorization.sql`, `activity_participant_rpc_grants.sql`, `membership_atomic_save_and_answers.sql`, `unified_profile_workspace_atomic.sql`, `road_id_digital_issuance.sql`, `group_owner_invites.sql`, `learn_metadata_mixed_context.sql`, `merch_checkout_integrity.sql`, `group_site_domain_checkout_admission.sql`, `email_queue_and_archive_hardening.sql`, `group_email_sender_mutations.sql`, `proximity_rpcs.sql`, and `group_accounting_*.sql`): `npm run test:db` (starts the minimal stack if stopped, or resets `.cache/supabase-local` when already running to replay the full migration history cleanly).
