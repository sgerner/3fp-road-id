import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const harness = { result: /** @type {any} */ (null), calls: 0 };
globalThis.__cronHealthHarness = harness;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: `data:text/javascript,${encodeURIComponent(`
					export const createServiceSupabaseClient = () => ({
						rpc: (name) => ({
							abortSignal: () => ({
								single: async () => {
									const harness = globalThis.__cronHealthHarness;
									harness.calls += 1;
									if (name !== 'cron_http_outcomes') throw new Error('unexpected rpc');
									return harness.result;
								}
							})
						})
					});
				`)}`
			};
		}
		return nextResolve(specifier, context);
	}
});

let instance = 0;

/** A fresh module instance has an empty cache. */
async function loadEndpoint(/** @type {unknown} */ result) {
	harness.result = result;
	harness.calls = 0;
	instance += 1;
	const { GET } = await import(`../../routes/api/health/cron/+server.js?instance=${instance}`);
	return async () => {
		const response = await GET();
		assert.equal(response.headers.get('cache-control'), 'no-store');
		return { status: response.status, body: await response.json() };
	};
}

const counts = (succeeded, failed) => ({ data: { succeeded, failed }, error: null });

test('cron health reports only cron_ok, tolerating up to five failures', async () => {
	const get = await loadEndpoint(counts(110, 5));
	assert.deepEqual(await get(), { status: 200, body: { cron_ok: true } });
});

test('cron health fails at six failures', async () => {
	const get = await loadEndpoint(counts(110, 6));
	assert.deepEqual(await get(), { status: 200, body: { cron_ok: false } });
});

test('cron health fails when nothing succeeded', async () => {
	const get = await loadEndpoint(counts(0, 0));
	assert.deepEqual(await get(), { status: 200, body: { cron_ok: false } });
});

test('cron health returns 503 without cron_ok when the check cannot run', async (t) => {
	t.mock.method(console, 'error', () => {});
	for (const result of [
		{ data: null, error: { message: 'relation "net._http_response" does not exist' } },
		{ data: null, error: null },
		{ data: {}, error: null }
	]) {
		const get = await loadEndpoint(result);
		assert.deepEqual(await get(), { status: 503, body: {} });
	}
});

test('cron health reuses one check for 60 seconds, including concurrent requests', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
	const get = await loadEndpoint(counts(10, 0));
	await Promise.all([get(), get(), get()]);
	harness.result = counts(0, 10);
	t.mock.timers.tick(59_999);
	assert.deepEqual((await get()).body, { cron_ok: true });
	assert.equal(harness.calls, 1);
	t.mock.timers.tick(1);
	assert.deepEqual((await get()).body, { cron_ok: false });
	assert.equal(harness.calls, 2);
});
