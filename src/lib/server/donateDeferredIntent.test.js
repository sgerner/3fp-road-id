import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compile, parse } from 'svelte/compiler';
import {
	buildPaymentSignature,
	buildRecipientKey,
	captureDonationPaymentSnapshot,
	createDonationPaymentPreparer
} from '../donations/paymentPreparation.js';

const donatePageUrl = new URL('../../routes/donate/+page.svelte', import.meta.url);
const donateSource = fs.readFileSync(donatePageUrl, 'utf8');

function createDeferred() {
	/** @type {(value: any) => void} */
	let resolve = () => {};
	/** @type {(reason?: any) => void} */
	let reject = () => {};
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function createMockStripeFactory() {
	const mountedHosts = [];
	const destroyedElements = [];
	let fetchUpdatesCalls = 0;

	const loadStripeImpl = async (_publishableKey, options) => ({
		connectedAccountId: options?.stripeAccount || '',
		elements({ clientSecret }) {
			return {
				clientSecret,
				async fetchUpdates() {
					fetchUpdatesCalls += 1;
				},
				create() {
					const element = {
						clientSecret,
						mount(host) {
							mountedHosts.push({ host, clientSecret, account: options?.stripeAccount });
						},
						focus() {},
						destroy() {
							destroyedElements.push(clientSecret);
						}
					};
					return element;
				}
			};
		}
	});

	return {
		loadStripeImpl,
		mountedHosts,
		destroyedElements,
		getFetchUpdatesCalls: () => fetchUpdatesCalls
	};
}

test('donate page compiles cleanly for client and server targets', () => {
	const clientCompiled = compile(donateSource, {
		filename: 'src/routes/donate/+page.svelte',
		generate: 'client'
	});
	const serverCompiled = compile(donateSource, {
		filename: 'src/routes/donate/+page.svelte',
		generate: 'server'
	});
	assert.ok(clientCompiled.js.code.length > 0);
	assert.ok(serverCompiled.js.code.length > 0);
});

test('donate page defers payment intent preparation until donor email interaction or submit and pauses on first mount', () => {
	const ast = parse(donateSource, { modern: true });
	assert.ok(ast.instance, 'Expected instance script in donate/+page.svelte');

	// Passive mounts must never call preparePaymentElement inside onMount
	assert.equal(
		/\bonMount\s*\([\s\S]*?preparePaymentElement/.test(donateSource),
		false,
		'donate/+page.svelte must not call preparePaymentElement on mount'
	);

	// Donor email input wires oninput, onchange, and onblur handlers for on-demand preparation
	assert.match(donateSource, /id="donor_email"[\s\S]*?oninput=\{handleDonorEmailInput\}/);
	assert.match(donateSource, /id="donor_email"[\s\S]*?onchange=\{handleDonorEmailCommit\}/);
	assert.match(donateSource, /id="donor_email"[\s\S]*?onblur=\{handleDonorEmailCommit\}/);

	// First-time mount inside startCheckout returns before stripe.confirmPayment
	const checkoutMatch = donateSource.match(
		/async function startCheckout\(event\)\s*\{([\s\S]*?)const \{ error: stripeError \} = await stripe\.confirmPayment/
	);
	assert.ok(checkoutMatch, 'Expected startCheckout before stripe.confirmPayment');
	const preConfirmBlock = checkoutMatch[1];
	assert.match(
		preConfirmBlock,
		/if\s*\(!paymentFormReady\)\s*\{[\s\S]*?await preparePaymentElement\([\s\S]*?\breturn;\s*\}/,
		'Expected startCheckout to return early after mounting paymentElement for the first time'
	);
});

test('stale response after group recipient change is aborted and never mounts or marks newer recipient prepared', async () => {
	const hostA = { id: 'host-a' };
	const state = {
		recipientType: 'group',
		groupSlug: 'group-a',
		amount: 25,
		donorName: 'Alex Rider',
		donorEmail: 'alex@example.com',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true,
		paymentElementHost: hostA
	};

	const inFlightFetch = createDeferred();
	/** @type {Array<{ url: string, signal: AbortSignal, body: any }>} */
	const fetchCalls = [];
	const errors = [];
	const stripeMock = createMockStripeFactory();

	const preparer = createDonationPaymentPreparer({
		getState: () => state,
		fetchImpl: async (url, init) => {
			fetchCalls.push({
				url: String(url),
				signal: /** @type {AbortSignal} */ (init?.signal),
				body: JSON.parse(String(init?.body || '{}'))
			});
			return inFlightFetch.promise;
		},
		loadStripeImpl: stripeMock.loadStripeImpl
	});

	const preparePromise = preparer.prepare({
		quiet: true,
		onError: (msg) => {
			if (msg) errors.push(msg);
		}
	});

	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].url, '/api/groups/group-a/donate/create-payment-intent');
	assert.equal(preparer.getInternalState().preparingPayment, true);
	assert.equal(fetchCalls[0].signal.aborted, false);

	// Navigate / switch recipient to group-b while group-a request is still in flight
	state.groupSlug = 'group-b';
	const changeOutcome = preparer.handleStateChange();
	assert.equal(changeOutcome, 'teardown');
	assert.equal(fetchCalls[0].signal.aborted, true, 'Expected in-flight fetch to be aborted');
	assert.equal(preparer.getInternalState().preparingPayment, false);

	// Even if the stale response resolves afterward, it must not mount or mark prepared
	inFlightFetch.resolve(
		Response.json({
			ok: true,
			clientSecret: 'pi_group_a_secret_123',
			paymentIntentId: 'pi_group_a',
			connectedAccountId: 'acct_group_a',
			returnUrl: 'https://3fp.org/donate/success?group=group-a',
			publishableKey: 'pk_test_123'
		})
	);

	const prepared = await preparePromise;
	assert.equal(prepared, false);
	assert.equal(stripeMock.mountedHosts.length, 0);
	assert.deepEqual(errors, []);

	const internal = preparer.getInternalState();
	assert.equal(internal.paymentFormReady, false);
	assert.equal(internal.paymentIntentId, '');
	assert.equal(internal.preparedSignature, '');
	assert.equal(internal.preparedRecipientKey, '');
});

test('stale response when donor details or amount change mid-flight never stamps newer signature onto older PaymentIntent', async () => {
	const host = { id: 'host-main' };
	const state = {
		recipientType: 'main',
		groupSlug: '',
		amount: 25,
		donorName: 'Casey',
		donorEmail: 'casey@example.co',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true,
		paymentElementHost: host
	};

	const loadStripeGate = createDeferred();
	const fetchCalls = [];
	const errors = [];
	const stripeMock = createMockStripeFactory();

	const preparer = createDonationPaymentPreparer({
		getState: () => state,
		fetchImpl: async (url, init) => {
			fetchCalls.push({
				url: String(url),
				body: JSON.parse(String(init?.body || '{}')),
				signal: init?.signal
			});
			return Response.json({
				ok: true,
				clientSecret: `pi_${fetchCalls.length}_secret`,
				paymentIntentId: `pi_${fetchCalls.length}`,
				connectedAccountId: 'acct_main',
				returnUrl: 'https://3fp.org/donate/success',
				publishableKey: 'pk_test_123'
			});
		},
		loadStripeImpl: async (pk, opts) => {
			if (fetchCalls.length === 1) {
				await loadStripeGate.promise;
			}
			return stripeMock.loadStripeImpl(pk, opts);
		}
	});

	const firstPrepare = preparer.prepare({
		quiet: true,
		onError: (msg) => {
			if (msg) errors.push(msg);
		}
	});

	// Wait a microtask so fetch resolves and prepare is awaiting loadStripeImpl
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].body.amount, 25);
	assert.equal(fetchCalls[0].body.donorEmail, 'casey@example.co');

	// Mutate donor email and amount BEFORE loadStripe finishes (even without calling handleStateChange yet)
	state.amount = 100;
	state.donorEmail = 'casey@example.com';

	loadStripeGate.resolve(undefined);
	const firstResult = await firstPrepare;

	assert.equal(firstResult, false, 'Stale preparation must not resolve as prepared');
	assert.equal(stripeMock.mountedHosts.length, 0, 'Stale PaymentElement must not mount');
	assert.equal(preparer.getInternalState().paymentFormReady, false);
	assert.equal(preparer.getInternalState().paymentIntentId, '');
	assert.equal(preparer.getInternalState().preparedSignature, '');
	assert.deepEqual(errors, []);

	// Subsequent preparation uses the updated $100 / casey@example.com snapshot and mounts cleanly
	const secondResult = await preparer.prepare({
		quiet: true,
		onError: (msg) => {
			if (msg) errors.push(msg);
		}
	});
	assert.equal(secondResult, true);
	assert.equal(fetchCalls.length, 2);
	assert.equal(fetchCalls[1].body.amount, 100);
	assert.equal(fetchCalls[1].body.donorEmail, 'casey@example.com');
	assert.equal(stripeMock.mountedHosts.length, 1);

	const internalAfterSecond = preparer.getInternalState();
	assert.equal(internalAfterSecond.paymentFormReady, true);
	assert.equal(internalAfterSecond.paymentIntentId, 'pi_2');
	assert.equal(internalAfterSecond.preparedAmount, '100.00');
	assert.equal(internalAfterSecond.preparedRecipientKey, buildRecipientKey(state));
	assert.equal(internalAfterSecond.preparedSignature, buildPaymentSignature(state));

	// Changing amount after valid mount keeps preparedSignature at $100 so syncDetails updates to $150
	const snapshotAt100 = captureDonationPaymentSnapshot(state);
	state.amount = 150;
	assert.equal(preparer.handleStateChange(), 'unchanged');
	assert.equal(preparer.getInternalState().preparedSignature, snapshotAt100.signature);
	assert.notEqual(preparer.getInternalState().preparedSignature, buildPaymentSignature(state));
});

test('aborted earlier preparation does not clobber a newer concurrent preparation', async () => {
	const state = {
		recipientType: 'group',
		groupSlug: 'group-one',
		amount: 25,
		donorName: '',
		donorEmail: 'donor@example.com',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true,
		paymentElementHost: { id: 'host' }
	};

	const firstFetch = createDeferred();
	const secondFetch = createDeferred();
	let callCount = 0;
	const errors = [];
	const stripeMock = createMockStripeFactory();

	const preparer = createDonationPaymentPreparer({
		getState: () => state,
		fetchImpl: async (_url, init) => {
			callCount += 1;
			if (callCount === 1) {
				init?.signal?.addEventListener('abort', () => {
					const abortErr = new Error('The operation was aborted.');
					abortErr.name = 'AbortError';
					firstFetch.reject(abortErr);
				});
				return firstFetch.promise;
			}
			return secondFetch.promise;
		},
		loadStripeImpl: stripeMock.loadStripeImpl
	});

	const p1 = preparer.prepare({
		quiet: true,
		onError: (msg) => {
			if (msg) errors.push(msg);
		}
	});

	// Switch to group-two and immediately start second preparation while first rejects asynchronously
	state.groupSlug = 'group-two';
	preparer.handleStateChange();
	const p2 = preparer.prepare({
		quiet: true,
		onError: (msg) => {
			if (msg) errors.push(msg);
		}
	});

	assert.equal(await p1, false);
	assert.equal(
		preparer.getInternalState().preparingPayment,
		true,
		'Aborting p1 must not reset preparingPayment while p2 is still in flight'
	);

	secondFetch.resolve(
		Response.json({
			ok: true,
			clientSecret: 'pi_group_two_secret',
			paymentIntentId: 'pi_group_two',
			connectedAccountId: 'acct_group_two',
			returnUrl: 'https://3fp.org/donate/success?group=group-two',
			publishableKey: 'pk_test_123'
		})
	);

	assert.equal(await p2, true);
	assert.deepEqual(errors, []);
	const finalState = preparer.getInternalState();
	assert.equal(finalState.paymentFormReady, true);
	assert.equal(finalState.paymentIntentId, 'pi_group_two');
	assert.equal(finalState.preparedRecipientKey, 'group:group-two');
	assert.equal(finalState.preparedSignature, buildPaymentSignature(state));
});

test('in-flight donor detail change aborts pending create-payment-intent and syncDetails syncs post-mount changes safely', async () => {
	const state = {
		recipientType: 'main',
		groupSlug: '',
		amount: 25,
		donorName: 'Jordan',
		donorEmail: 'jordan@example.co',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true,
		paymentElementHost: { id: 'host-sync' }
	};

	const pendingFetch = createDeferred();
	/** @type {Array<{ url: string, body: any, signal?: AbortSignal }>} */
	const calls = [];
	const stripeMock = createMockStripeFactory();

	const preparer = createDonationPaymentPreparer({
		getState: () => state,
		fetchImpl: async (url, init) => {
			calls.push({
				url: String(url),
				body: JSON.parse(String(init?.body || '{}')),
				signal: init?.signal ?? undefined
			});
			if (calls.length === 1) {
				return pendingFetch.promise;
			}
			if (String(url) === '/api/donations/update-payment-intent') {
				return Response.json({ ok: true, amountCents: Math.round(Number(state.amount) * 100) });
			}
			return Response.json({
				ok: true,
				clientSecret: 'pi_fresh_secret',
				paymentIntentId: 'pi_fresh',
				connectedAccountId: 'acct_main',
				returnUrl: 'https://3fp.org/donate/success',
				publishableKey: 'pk_test_123'
			});
		},
		loadStripeImpl: stripeMock.loadStripeImpl
	});

	// 1. Start preparation, then edit donorEmail while create-payment-intent is still pending
	const stalePromise = preparer.prepare({ quiet: true });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].signal?.aborted, false);

	state.donorEmail = 'jordan@example.com';
	assert.equal(preparer.handleStateChange(), 'invalidated');
	assert.equal(calls[0].signal?.aborted, true);
	assert.equal(preparer.getInternalState().preparingPayment, false);

	pendingFetch.resolve(
		Response.json({
			ok: true,
			clientSecret: 'pi_stale_secret',
			paymentIntentId: 'pi_stale',
			connectedAccountId: 'acct_main',
			returnUrl: 'https://3fp.org/donate/success',
			publishableKey: 'pk_test_123'
		})
	);
	assert.equal(await stalePromise, false);
	assert.equal(preparer.getInternalState().paymentFormReady, false);

	// 2. Prepare cleanly with updated email, then change amount + message after mount and syncDetails
	assert.equal(await preparer.prepare({ quiet: true }), true);
	assert.equal(preparer.getInternalState().paymentIntentId, 'pi_fresh');
	assert.equal(preparer.getInternalState().preparedAmount, '25.00');

	state.amount = 75;
	state.donorMessage = 'Keep streets safe!';
	assert.notEqual(preparer.getInternalState().preparedSignature, buildPaymentSignature(state));

	assert.equal(await preparer.syncDetails(), true);
	assert.equal(calls.at(-1)?.url, '/api/donations/update-payment-intent');
	assert.equal(calls.at(-1)?.body.paymentIntentId, 'pi_fresh');
	assert.equal(calls.at(-1)?.body.amount, 75);
	assert.equal(calls.at(-1)?.body.donorMessage, 'Keep streets safe!');
	assert.equal(stripeMock.getFetchUpdatesCalls(), 1);
	assert.equal(preparer.getInternalState().preparedAmount, '75.00');
	assert.equal(preparer.getInternalState().preparedSignature, buildPaymentSignature(state));
});
