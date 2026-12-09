import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CI_EVENT_ENV_KEYS, withoutCiEventEnv } from './ciEventEnv.js';

const SCRIPT_PATH = fileURLToPath(
	new URL('../../../../scripts/check-supabase-migrations.mjs', import.meta.url)
);

const PUSH_ENV = {
	...process.env,
	GITHUB_EVENT_NAME: 'push',
	GITHUB_EVENT_BEFORE: 'not-a-real-sha',
	GITHUB_BASE_REF: 'main'
};

test('withoutCiEventEnv drops CI event variables, keeps the rest, and does not mutate its input', () => {
	const input = { PATH: '/bin', ...Object.fromEntries(CI_EVENT_ENV_KEYS.map((key) => [key, 'x'])) };
	const output = withoutCiEventEnv(input);

	assert.deepEqual(output, { PATH: '/bin' });
	for (const key of CI_EVENT_ENV_KEYS) assert.equal(input[key], 'x');
});

test('push-event variables break the migration check unless removed by withoutCiEventEnv', () => {
	const polluted = spawnSync(process.execPath, [SCRIPT_PATH], { env: PUSH_ENV, encoding: 'utf8' });
	assert.notEqual(polluted.status, 0);
	assert.match(polluted.stderr, /invalid GITHUB_EVENT_BEFORE/);

	const isolated = spawnSync(process.execPath, [SCRIPT_PATH], {
		env: withoutCiEventEnv(PUSH_ENV),
		encoding: 'utf8'
	});
	assert.doesNotMatch(isolated.stderr, /invalid GITHUB_EVENT_BEFORE/);
});
