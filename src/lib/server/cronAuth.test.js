import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const hooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '#lib/server/activities') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const getCronSecretVerifier = (job, token) => job === "sms_dispatch" && token === "valid"'
			};
		}
		return nextResolve(specifier, context);
	}
});
const { readCronSecret, verifyCronRequest } = await import('./cronAuth.js');
hooks.deregister();

const cron = 'x-cron-secret';
const auth = 'authorization';
const legacy = 'x-vercel-secret';
const vercel = 'x-vercel-cron-secret';

for (const [jobs, order] of [
	[
		['ride_emails', 'group_update_emails', 'sms_dispatch'],
		[cron, auth]
	],
	[
		['membership_emails', 'volunteer_emails'],
		[cron, auth, legacy]
	],
	[
		['domain_status_poll', 'rides_import_weeklyrides', 'social_publish', 'storage_media_dedupe'],
		[auth, cron, legacy]
	],
	[
		['domain_renewals', 'group_accounting_sync', 'merch_sync_printful'],
		[auth, cron, vercel]
	]
]) {
	for (const job of jobs) {
		test(`${job} only accepts its configured headers in precedence order`, () => {
			const headers = new Headers({
				[auth]: 'bEaReR   authorization',
				[cron]: cron,
				[legacy]: legacy,
				[vercel]: vercel
			});
			for (const header of order) {
				assert.equal(readCronSecret({ headers }, job), header);
				headers.delete(header);
			}
			assert.equal(readCronSecret({ headers }, job), '');
		});
	}
}

test('verification binds one credential to the named job and fails closed', async () => {
	const headers = new Headers();
	const verify = (job) => verifyCronRequest({ headers }, job);
	assert.equal(await verify('sms_dispatch'), false);
	headers.set(auth, 'valid');
	assert.equal(await verify('sms_dispatch'), true);
	assert.equal(await verify('ride_emails'), false);
	assert.equal(readCronSecret({ headers }, 'unknown'), '');
	headers.set(cron, 'invalid');
	assert.equal(await verify('sms_dispatch'), false);
});
