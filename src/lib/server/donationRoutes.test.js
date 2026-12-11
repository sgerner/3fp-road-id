import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
	ANONYMITY_NOTICE,
	GROUP_TAX_NOTICE,
	MAIN_ORG_TAX_NOTICE,
	resolveDonationGroupSlug
} from '../donations/constants.js';
import { createDonationPaymentIntentHandler, loadDonationPageData } from './donationRoutes.js';
import * as mainPaymentIntentRoute from '../../routes/api/donations/create-payment-intent/+server.js';
import * as groupPaymentIntentRoute from '../../routes/api/groups/[slug]/donate/create-payment-intent/+server.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { default: DonatePage } = await import('../../routes/donate/+page.svelte');

/**
 * @param {string} html
 */
function parseAnchors(html) {
	return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]*)"/)?.[1] ?? '',
		text: inner
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<[^>]+>/g, '')
			.replace(/\s+/g, ' ')
			.trim()
	}));
}

let ipCounter = 0;

function nextClientIp() {
	ipCounter += 1;
	return `203.0.113.${ipCounter}`;
}

/**
 * @param {any} body
 * @param {{
 *   url?: string,
 *   params?: Record<string, string>,
 *   ip?: string,
 *   rawBody?: string | null
 * }} [options]
 */
function createJsonEvent(
	body,
	{
		url = 'https://3fp.org/api/donations/create-payment-intent',
		params = {},
		ip = nextClientIp(),
		rawBody = null
	} = {}
) {
	const serialized = rawBody !== null ? rawBody : JSON.stringify(body);
	return {
		url: new URL(url),
		params,
		request: new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: serialized
		}),
		getClientAddress() {
			return ip;
		}
	};
}

test('loadDonationPageData serializes enabled main recipient, Stripe readiness, prefill, and query flags', async () => {
	let publishableKeyCalls = 0;
	const data = await loadDonationPageData(
		{
			url: new URL(
				'https://3fp.org/donate?amount=50&name=Alex&email=alex%40example.org&canceled=1&stripe=connected&reason=ok'
			),
			recipientType: 'main',
			groupSlug: '',
			isAdmin: true,
			showManageMain: true
		},
		{
			async getDonationRecipient(args) {
				assert.deepEqual(args, { recipientType: 'main', groupSlug: '' });
				return {
					type: 'main',
					label: '3 Feet Please',
					group: null,
					claimed: false,
					donationAccount: {
						stripe_account_id: ' acct_main_123 ',
						charges_enabled: true,
						stripe_account_email: 'treasurer@3fp.org',
						connected_at: '2026-01-15T00:00:00Z'
					}
				};
			},
			resolveStripePublishableKey() {
				publishableKeyCalls += 1;
				return 'pk_test_main';
			}
		}
	);

	assert.equal(publishableKeyCalls, 1);
	assert.deepEqual(data, {
		loadError: '',
		groupSlug: '',
		requestedRecipientType: 'main',
		prefill: {
			amount: 50,
			donorName: 'Alex',
			donorEmail: 'alex@example.org'
		},
		publishableKey: 'pk_test_main',
		connectedAccountId: 'acct_main_123',
		recipient: {
			type: 'main',
			label: '3 Feet Please',
			group: null,
			donationEnabled: true,
			claimed: true,
			accountConnected: true,
			accountReady: true,
			accountEmail: 'treasurer@3fp.org',
			connectedAt: '2026-01-15T00:00:00Z'
		},
		taxNotice: MAIN_ORG_TAX_NOTICE,
		anonymityNotice: ANONYMITY_NOTICE,
		canceled: true,
		stripeStatus: 'connected',
		stripeReason: 'ok',
		showManageMain: true,
		isAdmin: true
	});
});

test('loadDonationPageData serializes group recipient payload and disables Stripe when unclaimed or charges_enabled is false', async () => {
	let publishableKeyCalls = 0;
	const unclaimedData = await loadDonationPageData(
		{
			url: new URL('https://3fp.org/groups/desert-spokes/donate'),
			recipientType: 'group',
			groupSlug: 'desert-spokes',
			notFoundOnMissingGroup: true,
			taxNotice: GROUP_TAX_NOTICE
		},
		{
			async getDonationRecipient() {
				return {
					type: 'group',
					label: 'Desert Spokes',
					claimed: false,
					group: {
						id: 'grp-1',
						slug: 'desert-spokes',
						name: 'Desert Spokes',
						is_published: false,
						extra_field_ignored: 'secret'
					},
					donationAccount: {
						stripe_account_id: 'acct_group_1',
						charges_enabled: true,
						stripe_account_email: 'team@desertspokes.org',
						connected_at: '2026-02-01T00:00:00Z'
					}
				};
			},
			resolveStripePublishableKey() {
				publishableKeyCalls += 1;
				return 'pk_test_should_not_be_called';
			}
		}
	);

	assert.equal(publishableKeyCalls, 0);
	assert.equal(unclaimedData.publishableKey, '');
	assert.equal(unclaimedData.connectedAccountId, '');
	assert.equal(unclaimedData.taxNotice, GROUP_TAX_NOTICE);
	assert.equal(unclaimedData.showManageMain, false);
	assert.equal(unclaimedData.isAdmin, false);
	assert.deepEqual(unclaimedData.recipient, {
		type: 'group',
		label: 'Desert Spokes',
		group: {
			id: 'grp-1',
			slug: 'desert-spokes',
			name: 'Desert Spokes',
			is_published: false
		},
		donationEnabled: false,
		claimed: false,
		accountConnected: true,
		accountReady: true,
		accountEmail: 'team@desertspokes.org',
		connectedAt: '2026-02-01T00:00:00Z'
	});

	const enabledGroupData = await loadDonationPageData(
		{
			url: new URL('https://3fp.org/donate?group=desert-spokes'),
			recipientType: 'group',
			groupSlug: 'desert-spokes'
		},
		{
			async getDonationRecipient() {
				return {
					type: 'group',
					label: 'Desert Spokes',
					claimed: true,
					group: {
						id: 'grp-1',
						slug: 'desert-spokes',
						name: 'Desert Spokes'
					},
					donationAccount: {
						stripe_account_id: 'acct_group_1',
						charges_enabled: true
					}
				};
			},
			resolveStripePublishableKey() {
				return 'pk_test_group';
			}
		}
	);

	assert.equal(enabledGroupData.recipient?.donationEnabled, true);
	assert.equal(enabledGroupData.recipient?.group?.is_published, true);
	assert.equal(enabledGroupData.recipient?.accountEmail, '');
	assert.equal(enabledGroupData.recipient?.connectedAt, null);
	assert.equal(enabledGroupData.publishableKey, 'pk_test_group');
	assert.equal(enabledGroupData.connectedAccountId, 'acct_group_1');
	assert.equal(enabledGroupData.taxNotice, GROUP_TAX_NOTICE);
});

test('loadDonationPageData throws 404 for missing group when enabled and preserves GROUP_TAX_NOTICE on non-404 errors', async () => {
	await assert.rejects(
		() =>
			loadDonationPageData(
				{
					url: new URL('https://3fp.org/groups/missing-club/donate'),
					recipientType: 'group',
					groupSlug: 'missing-club',
					notFoundOnMissingGroup: true,
					taxNotice: GROUP_TAX_NOTICE
				},
				{
					async getDonationRecipient() {
						throw new Error('Group not found.');
					}
				}
			),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 404);
			assert.equal(thrown?.body?.message, 'Group not found.');
			return true;
		}
	);

	const non404Data = await loadDonationPageData(
		{
			url: new URL('https://3fp.org/groups/desert-spokes/donate'),
			recipientType: 'group',
			groupSlug: 'desert-spokes',
			notFoundOnMissingGroup: true,
			taxNotice: GROUP_TAX_NOTICE
		},
		{
			async getDonationRecipient() {
				throw new Error('Supabase connection failed.');
			}
		}
	);

	assert.equal(non404Data.loadError, 'Supabase connection failed.');
	assert.equal(non404Data.recipient, null);
	assert.equal(non404Data.taxNotice, GROUP_TAX_NOTICE);
	assert.equal(non404Data.publishableKey, '');
	assert.equal(non404Data.connectedAccountId, '');

	const nullRecipientData = await loadDonationPageData(
		{
			url: new URL('https://3fp.org/donate'),
			recipientType: 'main',
			groupSlug: ''
		},
		{
			async getDonationRecipient() {
				return null;
			}
		}
	);

	assert.equal(nullRecipientData.loadError, 'Unable to load donation recipient.');
	assert.equal(nullRecipientData.recipient, null);
	assert.equal(nullRecipientData.requestedRecipientType, 'main');
	assert.equal(nullRecipientData.taxNotice, MAIN_ORG_TAX_NOTICE);
});

test('loadDonationPageData exposes requestedRecipientType and GROUP_TAX_NOTICE when /donate group lookup fails without 404', async () => {
	const failedGroupData = await loadDonationPageData(
		{
			url: new URL('https://3fp.org/donate?group=nonexistent-group-xyz'),
			recipientType: 'group',
			groupSlug: 'nonexistent-group-xyz',
			notFoundOnMissingGroup: false
		},
		{
			async getDonationRecipient(args) {
				assert.deepEqual(args, { recipientType: 'group', groupSlug: 'nonexistent-group-xyz' });
				throw new Error('Group not found.');
			}
		}
	);

	assert.equal(failedGroupData.requestedRecipientType, 'group');
	assert.equal(failedGroupData.groupSlug, 'nonexistent-group-xyz');
	assert.equal(failedGroupData.recipient, null);
	assert.equal(failedGroupData.loadError, 'Group not found.');
	assert.equal(failedGroupData.taxNotice, GROUP_TAX_NOTICE);
	assert.equal(failedGroupData.publishableKey, '');
	assert.equal(failedGroupData.connectedAccountId, '');
});

test('donate/+page.svelte suppresses 501(c)(3) hero claims and renders recovery links for invalid group, groupSlug, and g query errors', async () => {
	for (const queryKey of ['group', 'groupSlug', 'g']) {
		const url = new URL(`https://3fp.org/donate?${queryKey}=nonexistent-group-xyz`);
		const groupSlug = resolveDonationGroupSlug(url.searchParams);
		const data = await loadDonationPageData(
			{
				url,
				recipientType: 'group',
				groupSlug,
				notFoundOnMissingGroup: false
			},
			{
				async getDonationRecipient() {
					throw new Error('Group not found.');
				}
			}
		);

		const rendered = render(DonatePage, { props: { data } });
		assert.doesNotMatch(rendered.body, /501\(c\)\(3\)/i);
		assert.doesNotMatch(rendered.body, /Tax-Deductible/i);
		assert.doesNotMatch(rendered.body, /99-3658890/);
		assert.match(rendered.body, /Donation recipient unavailable/i);
		assert.match(rendered.body, /Unable to load donation form/i);
		assert.match(rendered.body, /Group not found\./);

		const anchors = parseAnchors(rendered.body);
		assert.ok(
			anchors.some((a) => a.href === '/donate' && /Donate to 3 Feet Please/i.test(a.text)),
			`expected Donate to 3 Feet Please recovery link for ?${queryKey}=`
		);
		assert.ok(
			anchors.some((a) => a.href === '/groups' && /Browse Groups/i.test(a.text)),
			`expected Browse Groups recovery link for ?${queryKey}=`
		);
	}

	// Null recipient fallback without loadError also suppresses 501(c)(3) claims and shows recovery links.
	const nullGroupRender = render(DonatePage, {
		props: {
			data: {
				loadError: '',
				groupSlug: '',
				requestedRecipientType: 'group',
				recipient: null,
				prefill: { amount: 25, donorName: '', donorEmail: '' }
			}
		}
	});
	assert.doesNotMatch(nullGroupRender.body, /501\(c\)\(3\)/i);
	assert.doesNotMatch(nullGroupRender.body, /Tax-Deductible/i);
	assert.doesNotMatch(nullGroupRender.body, /99-3658890/);
	assert.match(nullGroupRender.body, /Recipient unavailable/i);
	const nullGroupAnchors = parseAnchors(nullGroupRender.body);
	assert.ok(
		nullGroupAnchors.some((a) => a.href === '/donate' && /Donate to 3 Feet Please/i.test(a.text))
	);
	assert.ok(nullGroupAnchors.some((a) => a.href === '/groups' && /Browse Groups/i.test(a.text)));

	// General load error with no group slug shows Try Again and Return Home links with neutral hero.
	const generalErrorData = await loadDonationPageData(
		{
			url: new URL('https://3fp.org/donate'),
			recipientType: 'main',
			groupSlug: ''
		},
		{
			async getDonationRecipient() {
				throw new Error('Supabase connection failed.');
			}
		}
	);
	const generalErrorRender = render(DonatePage, { props: { data: generalErrorData } });
	assert.doesNotMatch(generalErrorRender.body, /501\(c\)\(3\)/i);
	assert.doesNotMatch(generalErrorRender.body, /Tax-Deductible/i);
	assert.doesNotMatch(generalErrorRender.body, /99-3658890/);
	assert.match(generalErrorRender.body, /Donation recipient unavailable/i);
	assert.match(generalErrorRender.body, /Supabase connection failed\./);
	const generalErrorAnchors = parseAnchors(generalErrorRender.body);
	assert.ok(generalErrorAnchors.some((a) => a.href === '/donate' && /Try Again/i.test(a.text)));
	assert.ok(generalErrorAnchors.some((a) => a.href === '/' && /Return Home/i.test(a.text)));
});

test('createDonationPaymentIntentHandler validates factory options', () => {
	assert.throws(
		() => createDonationPaymentIntentHandler(/** @type {any} */ (null)),
		/options object is required/
	);
	assert.throws(
		() => createDonationPaymentIntentHandler({ rateLimitName: '   ' }),
		/rateLimitName/
	);
	assert.throws(
		() => createDonationPaymentIntentHandler({ rateLimitName: 'valid', limit: 0 }),
		/limit/
	);
	assert.throws(
		() => createDonationPaymentIntentHandler({ rateLimitName: 'valid', windowMs: -1 }),
		/windowMs/
	);
	assert.throws(
		() => createDonationPaymentIntentHandler({ rateLimitName: 'valid', maxBodyBytes: 0 }),
		/maxBodyBytes/
	);
	assert.throws(
		() => createDonationPaymentIntentHandler({ rateLimitName: 'valid', errorLabel: '' }),
		/errorLabel/
	);
	assert.throws(
		() =>
			createDonationPaymentIntentHandler({
				rateLimitName: 'valid',
				resolveRecipient: /** @type {any} */ ('not-a-function')
			}),
		/resolveRecipient/
	);
});

test('createDonationPaymentIntentHandler enforces rate limits and isolates distinct buckets', async () => {
	const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const clientIp = nextClientIp();
	const deps = {
		async createDonationPaymentIntent() {
			return {
				ok: true,
				clientSecret: 'pi_1_secret_abc',
				paymentIntentId: 'pi_1',
				connectedAccountId: 'acct_1',
				returnUrl: 'https://3fp.org/donate/success'
			};
		},
		getStripePublishableKey() {
			return 'pk_test_123';
		}
	};

	const mainHandler = createDonationPaymentIntentHandler(
		{ rateLimitName: `test-main-bucket-${suffix}`, limit: 1 },
		deps
	);
	const groupHandler = createDonationPaymentIntentHandler(
		{
			rateLimitName: `test-group-bucket-${suffix}`,
			limit: 1,
			resolveRecipient: (event) => ({ recipientType: 'group', groupSlug: event.params.slug })
		},
		deps
	);

	const firstMain = await mainHandler(createJsonEvent({ amount: 25 }, { ip: clientIp }));
	assert.equal(firstMain.status, 200);

	const secondMain = await mainHandler(createJsonEvent({ amount: 25 }, { ip: clientIp }));
	assert.equal(secondMain.status, 429);

	// Distinct bucket for the same IP must still succeed.
	const firstGroup = await groupHandler(
		createJsonEvent({ amount: 25 }, { ip: clientIp, params: { slug: 'desert-spokes' } })
	);
	assert.equal(firstGroup.status, 200);
});

test('createDonationPaymentIntentHandler rejects malformed, non-object, and oversized JSON payloads', async () => {
	const handler = createDonationPaymentIntentHandler(
		{ rateLimitName: `test-invalid-json-${Date.now()}` },
		{
			async createDonationPaymentIntent() {
				throw new Error('Should not be called');
			},
			getStripePublishableKey() {
				return 'pk_test_123';
			}
		}
	);

	const invalidJsonRes = await handler(createJsonEvent(null, { rawBody: '{not valid json' }));
	assert.equal(invalidJsonRes.status, 400);

	const arrayRes = await handler(createJsonEvent(['not', 'an', 'object']));
	assert.equal(arrayRes.status, 400);
	assert.deepEqual(await arrayRes.json(), { error: 'Invalid JSON payload.' });

	const nullRes = await handler(createJsonEvent(null, { rawBody: 'null' }));
	assert.equal(nullRes.status, 400);
	assert.deepEqual(await nullRes.json(), { error: 'Invalid JSON payload.' });

	const oversizedRes = await handler(createJsonEvent({ donorMessage: 'x'.repeat(17 * 1024) }));
	assert.equal(oversizedRes.status, 413);
});

test('createDonationPaymentIntentHandler forwards success payloads, strict anonymity coercion, and domain error statuses', async () => {
	/** @type {any[]} */
	const capturedArgs = [];
	const handler = createDonationPaymentIntentHandler(
		{
			rateLimitName: `test-success-error-${Date.now()}`,
			resolveRecipient: (event) => ({ recipientType: 'group', groupSlug: event.params.slug })
		},
		{
			async createDonationPaymentIntent(args) {
				capturedArgs.push(args);
				if (args.amount === -1) {
					return { ok: false, error: 'Invalid donation amount.', status: 422 };
				}
				if (args.amount === 0) {
					return { ok: false };
				}
				return {
					ok: true,
					clientSecret: 'pi_group_secret_999',
					paymentIntentId: 'pi_group_999',
					connectedAccountId: 'acct_group_999',
					returnUrl: 'https://3fp.org/donate/success?group=desert-spokes'
				};
			},
			getStripePublishableKey() {
				return 'pk_test_group_999';
			}
		}
	);

	const okRes = await handler(
		createJsonEvent(
			{
				amount: 40,
				donorName: 'Jordan',
				donorEmail: 'jordan@example.org',
				donorMessage: 'Ride safe!',
				requestAnonymity: 'true'
			},
			{
				url: 'https://3fp.org/api/groups/desert-spokes/donate/create-payment-intent',
				params: { slug: 'desert-spokes' }
			}
		)
	);
	assert.equal(okRes.status, 200);
	assert.deepEqual(await okRes.json(), {
		ok: true,
		clientSecret: 'pi_group_secret_999',
		paymentIntentId: 'pi_group_999',
		connectedAccountId: 'acct_group_999',
		returnUrl: 'https://3fp.org/donate/success?group=desert-spokes',
		publishableKey: 'pk_test_group_999'
	});
	assert.equal(capturedArgs[0].recipientType, 'group');
	assert.equal(capturedArgs[0].groupSlug, 'desert-spokes');
	assert.equal(capturedArgs[0].requestAnonymity, false);

	const customErrRes = await handler(
		createJsonEvent({ amount: -1 }, { params: { slug: 'desert-spokes' } })
	);
	assert.equal(customErrRes.status, 422);
	assert.deepEqual(await customErrRes.json(), { error: 'Invalid donation amount.' });

	const defaultErrRes = await handler(
		createJsonEvent({ amount: 0 }, { params: { slug: 'desert-spokes' } })
	);
	assert.equal(defaultErrRes.status, 400);
	assert.deepEqual(await defaultErrRes.json(), { error: 'Failed to create payment intent.' });
});

test('createDonationPaymentIntentHandler logs structured { groupSlug, message } payloads on unexpected errors', async () => {
	/** @type {Array<{ label: string, payload: any }>} */
	const loggedErrors = [];
	const logger = {
		error(label, payload) {
			loggedErrors.push({ label, payload });
		}
	};

	const mainHandler = createDonationPaymentIntentHandler(
		{
			rateLimitName: `test-log-main-${Date.now()}`,
			errorLabel: 'Donation payment intent error'
		},
		{
			async createDonationPaymentIntent() {
				throw new Error('Stripe API timeout');
			},
			getStripePublishableKey() {
				return 'pk_test_123';
			},
			logger
		}
	);

	const mainRes = await mainHandler(createJsonEvent({ recipient: 'main', amount: 25 }));
	assert.equal(mainRes.status, 500);
	assert.deepEqual(await mainRes.json(), { error: 'Failed to create payment intent.' });

	const groupHandler = createDonationPaymentIntentHandler(
		{
			rateLimitName: `test-log-group-${Date.now()}`,
			errorLabel: 'Group donation payment intent error',
			resolveRecipient: (event) => ({ recipientType: 'group', groupSlug: event.params.slug })
		},
		{
			async createDonationPaymentIntent() {
				throw {};
			},
			getStripePublishableKey() {
				return 'pk_test_123';
			},
			logger
		}
	);

	const groupRes = await groupHandler(
		createJsonEvent({ amount: 25 }, { params: { slug: 'desert-spokes' } })
	);
	assert.equal(groupRes.status, 500);
	assert.deepEqual(await groupRes.json(), { error: 'Failed to create payment intent.' });

	assert.deepEqual(loggedErrors, [
		{
			label: 'Donation payment intent error',
			payload: {
				groupSlug: null,
				message: 'Stripe API timeout'
			}
		},
		{
			label: 'Group donation payment intent error',
			payload: {
				groupSlug: 'desert-spokes',
				message: 'unknown_error'
			}
		}
	]);
});

test('exported payment intent route handlers reject invalid JSON payloads cleanly', async () => {
	assert.equal(typeof mainPaymentIntentRoute.POST, 'function');
	assert.equal(typeof groupPaymentIntentRoute.POST, 'function');

	const mainRes = await mainPaymentIntentRoute.POST(createJsonEvent(['invalid']));
	assert.equal(mainRes.status, 400);
	assert.deepEqual(await mainRes.json(), { error: 'Invalid JSON payload.' });

	const groupRes = await groupPaymentIntentRoute.POST(
		createJsonEvent(['invalid'], { params: { slug: 'desert-spokes' } })
	);
	assert.equal(groupRes.status, 400);
	assert.deepEqual(await groupRes.json(), { error: 'Invalid JSON payload.' });
});
