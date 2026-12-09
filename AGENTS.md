# Repository Instructions

## Git and pull requests

- Never commit, push, create a branch, open a pull request, merge, or alter git history unless the user explicitly asks. An ordinary request to implement or fix something authorizes code edits only; leave changes uncommitted and unpushed for review.
- `main` is protected by the "Protect main with CI" ruleset (no bypass). Changes reach it only through an up-to-date pull request whose `verify`, `build`, and `tests` checks pass, so a requested commit or push means a pull request.
- To ship: create a short-lived branch before committing (keeps local `main` equal to `origin/main`), keep each pull request to one concern, open it, wait for CI, and squash-merge only when the user asks.
- `gh pr edit` fails in this repo (deprecated Projects GraphQL field). Update a description with `gh api -X PATCH repos/sgerner/3fp-road-id/pulls/<number> -F body=@<file>`.
- Roll back a regression with a revert pull request squash-merged onto `main`.

## Checks before committing

Use Node 24 (`package.json` engines). If the default Node is newer, use `~/.nvm/versions/node/v24.*`.

- `npm run audit`
- `npm run lint`
- `npm run check`
- `npm run check:farin`
- `npm run test:farin`
- `npm test`

Also run `npm run test:stripe-webhook` for Stripe, Connect, or accounting webhook changes, and the production build and Node server checks for build, server startup, or server dependency changes. Test tiers, setup (`shellcheck`, Docker, Playwright), CI jobs, hooks, and workflow/Dockerfile pinning rules are in [docs/development/checks.md](docs/development/checks.md).

For `.github/workflows/` or `ops/farin/` changes, keep external actions pinned to 40-character commit SHAs, `actions/checkout` steps on `persist-credentials: false`, and `ops/farin/Dockerfile` `FROM` stages pinned to `@sha256` (`npm run check:farin` enforces this).

Test rules:

- Tests that spawn scripts must pass `env: withoutCiEventEnv()` from `src/lib/server/testSupport/ciEventEnv.js`.
- Stubs of external tools must enforce the real tool's constraints (flags, versions, argument forms).

## Supabase migrations

- Filenames match `^\d{14}_[a-z0-9_]+\.sql$` with a valid, unique UTC timestamp, sorted strictly after the newest version on `main`.
- Migrations already on `main` are immutable; add a new forward migration instead.
- A branch that changes `supabase/migrations/` must be up to date with `main`. `npm run check:migrations` enforces all of this.
- Apply forward migrations to the hosted Supabase project before merging code that needs them; the Farin deploy does not run them.
- For migration, trigger, RPC grant, or RLS changes, also run the local Supabase suites (`npm run test:db`); see [docs/development/checks.md](docs/development/checks.md#local-supabase).

## Farin deploys

Details are in [ops/farin/README.md](ops/farin/README.md).

- Every push to `main` deploys to Farin (45.142.194.24) automatically after `verify`, `build`, `tests`, and `attest-release` pass. Tags and GitHub Releases do not deploy.
- The root gatekeeper `/usr/local/sbin/deploy-3fp-release` is installed from `ops/farin/deploy-release.sh` by hand. Gatekeeper-stage changes need `readonly gatekeeper_revision` bumped in that script and `GATEKEEPER_PIN` updated in `src/lib/server/farinDeploy.test.js` (the test prints the new hash).
- Before merging a gatekeeper-stage change, refresh the installed gatekeeper on Farin from the pull request's exact file: `sudo /opt/3fp-farin-release/ops/farin/install-deployer.sh --refresh-script <file>`. A stale gatekeeper exits `3` without deploying. After refreshing, re-run the `deploy-farin` job.
- Other `ops/farin/deploy-release.sh` changes (`--post-checkout`) ship with the deploy. Changes to `install-deployer.sh` or the `3fp.org, www.3fp.org` Caddy block need host steps; the Caddyfile is `/root/wazi2/ops/caddy-config/Caddyfile` and deploys through wazi2.
- The gatekeeper and CI need GitHub CLI `gh` 2.106.1 or newer (CI installs a pinned copy; Farin must have it on root's `PATH`).
- A failure on `main` opens a `main-red` issue. The hourly `production-staleness` workflow compares `/api/health` `revision` with `main` and opens a `production-stale` issue when production lags.
