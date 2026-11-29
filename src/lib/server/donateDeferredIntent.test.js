import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compile, parse } from 'svelte/compiler';
import {
	buildDonationIntentUrl,
	buildPaymentSignature,
	buildRecipientKey,
	captureDonationPaymentSnapshot,
	createDonationIntentCoordinator,
	doesSnapshotMatchState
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

test('donate page defers PaymentIntent creation until submit and pauses on first-time mount inside startCheckout', () => {
	const ast = parse(donateSource, { modern: true });
	assert.ok(ast.instance, 'Expected instance script in donate/+page.svelte');

	// Passive mounts must never create a PaymentIntent in onMount or preparePaymentElement
	assert.equal(
		/\bonMount\s*\([\s\S]*?createPaymentIntent/.test(donateSource),
		false,
		'donate/+page.svelte must not create a PaymentIntent on mount'
	);
	const prepareMatch = donateSource.match(/async function preparePaymentElement\([\s\S]*?\n\t\}\n/);
	assert.ok(prepareMatch, 'Expected preparePaymentElement function');
	assert.doesNotMatch(prepareMatch[0], /create-payment-intent/);

	// Donor email input wires oninput, onchange, and onblur handlers
	assert.match(donateSource, /id="donor_email"[\s\S]*?oninput=\{handleDonorEmailInput\}/);
	assert.match(donateSource, /id="donor_email"[\s\S]*?onchange=\{handleDonorEmailCommit\}/);
	assert.match(donateSource, /id="donor_email"[\s\S]*?onblur=\{handleDonorEmailCommit\}/);

	// First-time mount inside startCheckout returns before elements.submit and stripe.confirmPayment
	const checkoutMatch = donateSource.match(
		/async function startCheckout\(event\)\s*\{([\s\S]*?)const \{ error: submitError \} = await elements\.submit\(\)/
	);
	assert.ok(checkoutMatch, 'Expected startCheckout before elements.submit');
	const preSubmitBlock = checkoutMatch[1];
	assert.match(
		preSubmitBlock,
		/if\s*\(!paymentFormReady\)\s*\{[\s\S]*?await preparePaymentElement\([\s\S]*?\breturn;\s*\}/,
		'Expected startCheckout to pause and return early after mounting paymentElement for the first time'
	);
});

test('stale create-payment-intent response after group recipient change is aborted and never attaches to newer recipient', async () => {
	const state = {
		recipientType: 'group',
		groupSlug: 'group-a',
		amount: 25,
		donorName: 'Alex Rider',
		donorEmail: 'alex@example.com',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true
	};

	const inFlightFetch = createDeferred();
	/** @type {Array<{ url: string, signal: AbortSignal, body: any }>} */
	const fetchCalls = [];

	const coordinator = createDonationIntentCoordinator({
		getState: () => state,
		fetchImpl: async (url, init) => {
			fetchCalls.push({
				url: String(url),
				signal: /** @type {AbortSignal} */ (init?.signal),
				body: JSON.parse(String(init?.body || '{}'))
			});
			return inFlightFetch.promise;
		}
	});

	const createPromise = coordinator.createForSubmission(25);

	assert.equal(fetchCalls.length, 1);
	assert.equal(
		fetchCalls[0].url,
		buildDonationIntentUrl({ recipientType: 'group', groupSlug: 'group-a' })
	);
	assert.equal(coordinator.getInternalState().intentInFlight, true);
	assert.equal(fetchCalls[0].signal.aborted, false);

	// Switch recipient to group-b while group-a request is still in flight
	state.groupSlug = 'group-b';
	const changeOutcome = coordinator.handleStateChange();
	assert.equal(changeOutcome, 'reset');
	assert.equal(fetchCalls[0].signal.aborted, true, 'Expected in-flight fetch to be aborted');
	assert.equal(coordinator.getInternalState().intentInFlight, false);

	// Even if the stale response resolves afterward, it must reject and never populate group-b state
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

	await assert.rejects(createPromise, /Donation details changed while preparing payment/);

	const internal = coordinator.getInternalState();
	assert.equal(internal.paymentIntentId, '');
	assert.equal(internal.paymentIntentClientSecret, '');
	assert.equal(internal.paymentReturnUrl, '');
	assert.equal(internal.preparedSignature, '');
	assert.equal(internal.preparedRecipientKey, '');
});

test('stale create-payment-intent response when donor details or amount change mid-flight never stamps newer signature onto older PaymentIntent', async () => {
	const state = {
		recipientType: 'main',
		groupSlug: '',
		amount: 25,
		donorName: 'Casey',
		donorEmail: 'casey@example.co',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true
	};

	const responseGate = createDeferred();
	const fetchCalls = [];

	const coordinator = createDonationIntentCoordinator({
		getState: () => state,
		fetchImpl: async (url, init) => {
			fetchCalls.push({
				url: String(url),
				body: JSON.parse(String(init?.body || '{}')),
				signal: init?.signal
			});
			if (fetchCalls.length === 1) {
				await responseGate.promise;
			}
			return Response.json({
				ok: true,
				clientSecret: `pi_${fetchCalls.length}_secret`,
				paymentIntentId: `pi_${fetchCalls.length}`,
				connectedAccountId: 'acct_main',
				returnUrl: 'https://3fp.org/donate/success',
				publishableKey: 'pk_test_123'
			});
		}
	});

	const firstCreate = coordinator.createForSubmission(25);
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].body.amount, 25);
	assert.equal(fetchCalls[0].body.donorEmail, 'casey@example.co');

	// Mutate donor email and amount BEFORE response resolves (even without calling handleStateChange yet)
	state.amount = 100;
	state.donorEmail = 'casey@example.com';
	assert.equal(
		doesSnapshotMatchState(captureDonationPaymentSnapshot({ ...state, amount: 25 }), state),
		false
	);

	responseGate.resolve(undefined);
	await assert.rejects(firstCreate, /Donation details changed while preparing payment/);

	assert.equal(coordinator.getInternalState().paymentIntentId, '');
	assert.equal(coordinator.getInternalState().preparedSignature, '');

	// Subsequent submission uses the updated $100 / casey@example.com snapshot cleanly
	const secondState = await coordinator.createForSubmission(100);
	assert.equal(fetchCalls.length, 2);
	assert.equal(fetchCalls[1].body.amount, 100);
	assert.equal(fetchCalls[1].body.donorEmail, 'casey@example.com');
	assert.equal(secondState.paymentIntentId, 'pi_2');
	assert.equal(secondState.preparedAmount, '100.00');
	assert.equal(secondState.preparedRecipientKey, buildRecipientKey(state));
	assert.equal(secondState.preparedSignature, buildPaymentSignature(state));

	// Changing amount after creation keeps preparedSignature at $100 so syncForSubmission updates to $150
	const snapshotAt100 = captureDonationPaymentSnapshot(state);
	state.amount = 150;
	assert.equal(coordinator.handleStateChange(), 'unchanged');
	assert.equal(coordinator.getInternalState().preparedSignature, snapshotAt100.signature);
	assert.notEqual(coordinator.getInternalState().preparedSignature, buildPaymentSignature(state));
});

test('aborted earlier PaymentIntent request does not clobber a newer concurrent request', async () => {
	const state = {
		recipientType: 'group',
		groupSlug: 'group-one',
		amount: 25,
		donorName: '',
		donorEmail: 'donor@example.com',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true
	};

	const firstFetch = createDeferred();
	const secondFetch = createDeferred();
	let callCount = 0;

	const coordinator = createDonationIntentCoordinator({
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
		}
	});

	const p1 = coordinator.createForSubmission(25);

	// Switch to group-two and immediately start second request while first rejects asynchronously
	state.groupSlug = 'group-two';
	coordinator.handleStateChange();
	const p2 = coordinator.createForSubmission(25);

	await assert.rejects(p1, /Donation details changed while preparing payment/);
	assert.equal(
		coordinator.getInternalState().intentInFlight,
		true,
		'Aborting p1 must not clear intentInFlight while p2 is still in flight'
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

	const finalState = await p2;
	assert.equal(finalState.paymentIntentId, 'pi_group_two');
	assert.equal(finalState.preparedRecipientKey, 'group:group-two');
	assert.equal(finalState.preparedSignature, buildPaymentSignature(state));
});

test('in-flight donor detail change aborts pending create-payment-intent and syncForSubmission syncs post-create changes safely', async () => {
	const state = {
		recipientType: 'main',
		groupSlug: '',
		amount: 25,
		donorName: 'Jordan',
		donorEmail: 'jordan@example.co',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true
	};

	const pendingFetch = createDeferred();
	/** @type {Array<{ url: string, body: any, signal?: AbortSignal }>} */
	const calls = [];

	const coordinator = createDonationIntentCoordinator({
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
		}
	});

	// 1. Start creation, then edit donorEmail while create-payment-intent is still pending
	const stalePromise = coordinator.createForSubmission(25);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].signal?.aborted, false);

	state.donorEmail = 'jordan@example.com';
	assert.equal(coordinator.handleStateChange(), 'invalidated');
	assert.equal(calls[0].signal?.aborted, true);
	assert.equal(coordinator.getInternalState().intentInFlight, false);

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
	await assert.rejects(stalePromise, /Donation details changed while preparing payment/);
	assert.equal(coordinator.getInternalState().paymentIntentId, '');

	// 2. Create cleanly with updated email, then change amount + message and sync via syncForSubmission
	const created = await coordinator.createForSubmission(25);
	assert.equal(created.paymentIntentId, 'pi_fresh');
	assert.equal(created.preparedAmount, '25.00');

	state.amount = 75;
	state.donorMessage = 'Keep streets safe!';
	assert.notEqual(coordinator.getInternalState().preparedSignature, buildPaymentSignature(state));

	const synced = await coordinator.syncForSubmission(75);
	assert.equal(calls.at(-1)?.url, '/api/donations/update-payment-intent');
	assert.equal(calls.at(-1)?.body.paymentIntentId, 'pi_fresh');
	assert.equal(calls.at(-1)?.body.amount, 75);
	assert.equal(calls.at(-1)?.body.donorMessage, 'Keep streets safe!');
	assert.equal(synced.preparedAmount, '75.00');
	assert.equal(synced.preparedSignature, buildPaymentSignature(state));
});
