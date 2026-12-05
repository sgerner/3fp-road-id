import assert from 'node:assert/strict';
import test from 'node:test';
import { withProviderSync } from './groupAccountingSync.js';

/**
 * @param {Record<string, any>} error
 * @param {string} provider
 */
async function captureSanitizedSyncFailure(error, provider) {
	/** @type {Array<[string, Record<string, any>]>} */
	const calls = [];
	/** @type {any} */
	const auth = {
		group: { id: 'group' },
		serviceSupabase: {
			/**
			 * @param {string} name
			 * @param {Record<string, any>} args
			 */
			async rpc(name, args) {
				calls.push([name, args]);
				return {
					data: name.startsWith('claim') ? { acquired: true, run_id: 'run' } : { recorded: true },
					error: null
				};
			}
		}
	};
	/** @type {{ code?: string, message: string } | null} */
	let caught = null;
	await assert.rejects(
		() =>
			withProviderSync(auth, provider, { trigger: 'manual' }, async () => {
				throw error;
			}),
		(/** @type {any} */ thrown) => {
			caught = thrown;
			return true;
		}
	);
	assert.ok(caught);
	const safeFailure = /** @type {{ code?: string, message: string }} */ (caught);
	assert.equal(calls[1]?.[0], 'finish_group_accounting_provider_sync');
	assert.equal(calls[1]?.[1].p_status, 'failed');
	assert.equal(calls[1]?.[1].p_error_code, safeFailure.code);
	assert.equal(calls[1]?.[1].p_error_message, safeFailure.message);
	return safeFailure;
}

test('provider failures expose safe messages and preserve known error classifications', async () => {
	const secret = 'sk_live_secret_do_not_expose';
	for (const error of [
		{ message: `Invalid API key ${secret}`, statusCode: 401 },
		{ message: `key ${secret} cannot access account`, code: 'account_invalid' },
		{ message: secret, statusCode: 503 }
	]) {
		const result = await captureSanitizedSyncFailure(error, 'stripe');
		assert.ok(!result.message.includes(secret));
		assert.notEqual(result.code, 'sync_failed');
	}
	const pendingResult = await captureSanitizedSyncFailure(
		{ code: 'provider_refresh_pending', message: secret },
		'stripe'
	);
	assert.equal(pendingResult.code, 'provider_refresh_pending');
	assert.ok(!pendingResult.message.includes(secret));

	const genericResult = await captureSanitizedSyncFailure({ message: secret }, 'mercury');
	assert.equal(genericResult.code, 'sync_failed');
	assert.ok(!genericResult.message.includes(secret));

	for (const [httpStatus, expected] of /** @type {const} */ ([
		[401, 'provider_auth'],
		[403, 'provider_permission'],
		[429, 'provider_rate_limited'],
		[503, 'provider_unavailable']
	])) {
		const result = await captureSanitizedSyncFailure({ message: secret, httpStatus }, 'mercury');
		assert.equal(result.code, expected);
		assert.ok(!result.message.includes(secret));
	}
});

test('provider leases prevent duplicate fetches and success is recorded only after the fetch finishes', async () => {
	const calls = [];
	/** @type {any} */
	const auth = {
		group: { id: 'group' },
		serviceSupabase: {
			async rpc(name, args) {
				calls.push([name, args]);
				return {
					data: name.startsWith('claim') ? { acquired: true, run_id: 'run' } : { recorded: true },
					error: null
				};
			}
		}
	};
	const result = await withProviderSync(auth, 'stripe', { trigger: 'cron' }, async () => {
		assert.equal(calls.length, 1);
		return { inserted: 2 };
	});
	assert.equal(result.sync_status, 'succeeded');
	assert.equal(calls[1][1].p_status, 'succeeded');
	assert.equal(calls[1][1].p_inserted_count, 2);
	auth.serviceSupabase.rpc = async () => ({
		data: { acquired: false, reason: 'backoff' },
		error: null
	});
	const skipped = await withProviderSync(auth, 'stripe', { trigger: 'cron' }, () => {
		throw Error('must not fetch');
	});
	assert.equal(skipped.skip_reason, 'sync_backoff');
});
