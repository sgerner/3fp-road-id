import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRideClient, loadRideEnv, parseFeedArgs } from '../../../scripts/lib/ride-cli.mjs';

test('ride imports preserve existing credentials and literal quoted values', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'ride-env-'));
	t.after(() => rmSync(dir, { recursive: true }));
	const file = join(dir, '.env');
	const env = { SUPABASE_SERVICE_ROLE_KEY: 'existing' };
	loadRideEnv(file, env);
	writeFileSync(
		file,
		`# comment
SUPABASE_SERVICE_ROLE_KEY=ignored
TOKEN = "value#with=padding"
TOKEN=ignored
OTHER='quoted'
malformed`
	);
	loadRideEnv(file, env);
	assert.deepEqual(env, {
		SUPABASE_SERVICE_ROLE_KEY: 'existing',
		TOKEN: 'value#with=padding',
		OTHER: 'quoted'
	});
});

test('ride client requires a service key, prefers public URL and disables session storage', () => {
	assert.throws(() => createRideClient({}), /PUBLIC_SUPABASE_URL/);
	assert.throws(
		() => createRideClient({ SUPABASE_URL: 'https://example.org' }),
		/SUPABASE_SERVICE_ROLE_KEY/
	);
	const env = { SUPABASE_URL: 'https://example.org', SUPABASE_SERVICE_ROLE_KEY: 'fixture' };
	assert.partialDeepStrictEqual(createRideClient(env), { supabaseUrl: env.SUPABASE_URL });
	const client = createRideClient({ ...env, PUBLIC_SUPABASE_URL: 'https://public.example.org' });
	assert.partialDeepStrictEqual(client, {
		supabaseUrl: 'https://public.example.org',
		auth: { persistSession: false, autoRefreshToken: false }
	});
});

test('feed imports keep source defaults and explicit overrides', () => {
	for (const required of [true, false]) {
		assert.equal(parseFeedArgs([], required).requireGeocoding, required);
		const flag = required ? '--allow-missing-geocode' : '--require-geocoding';
		assert.deepEqual(
			parseFeedArgs(
				['--created-by-user-id', 'id', '--draft', '--all', '--dry-run', flag],
				required
			),
			{
				createdByUserId: 'id',
				publish: false,
				onlyNew: false,
				dryRun: true,
				requireGeocoding: !required
			}
		);
	}
	assert.throws(() => parseFeedArgs(['--unknown'], false), /Unknown argument/);
});
