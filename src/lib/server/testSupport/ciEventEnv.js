/**
 * GitHub Actions event variables read by `scripts/check-supabase-migrations.mjs`. On push or pull
 * request runs they point the check at commits that fixture repositories do not contain.
 */
export const CI_EVENT_ENV_KEYS = ['GITHUB_EVENT_NAME', 'GITHUB_EVENT_BEFORE', 'GITHUB_BASE_REF'];

/**
 * Returns a copy of `env` without CI event variables so spawned scripts behave the same locally,
 * on pull requests, and on pushes to `main`. Pass the result as `env:` to child processes or to
 * script entry points; never mutate `process.env` in tests.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function withoutCiEventEnv(env = process.env) {
	const clean = { ...env };
	for (const key of CI_EVENT_ENV_KEYS) delete clean[key];
	return clean;
}
