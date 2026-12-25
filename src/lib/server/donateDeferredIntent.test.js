import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { compile, parse } from 'svelte/compiler';
import { build as buildVite, createServer as createViteServer } from 'vite';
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

test('donate page guards main Stripe disconnect with ConfirmDialog instead of calling disconnectMainStripe directly', () => {
	assert.match(
		donateSource,
		/import\s+ConfirmDialog\s+from\s+['"]#lib\/components\/ui\/ConfirmDialog\.svelte['"]/,
		'Expected donate/+page.svelte to import ConfirmDialog'
	);

	// Admin Disconnect button must not bind onclick directly to disconnectMainStripe
	assert.doesNotMatch(
		donateSource,
		/onclick=\{disconnectMainStripe\}/,
		'Admin Disconnect button must not call disconnectMainStripe directly'
	);

	// Admin section must bind disconnectBtnEl, invoke requestDisconnectMainStripe, and render ConfirmDialog
	const manageMainMatch = donateSource.match(
		/\{#if data\.showManageMain\}([\s\S]*?)<!-- DONATION FORM \/ STATUS -->/
	);
	assert.ok(manageMainMatch, 'Expected data.showManageMain admin block in donate/+page.svelte');
	const manageMainBlock = manageMainMatch[1];

	assert.match(manageMainBlock, /bind:this=\{disconnectBtnEl\}/);
	assert.match(manageMainBlock, /onclick=\{requestDisconnectMainStripe\}/);
	assert.match(manageMainBlock, /<ConfirmDialog[\s\S]*?tone="danger"/);
	assert.match(manageMainBlock, /<ConfirmDialog[\s\S]*?busy=\{disconnecting\}/);
	assert.match(manageMainBlock, /<ConfirmDialog[\s\S]*?returnFocusEl=\{disconnectBtnEl\}/);
	assert.match(manageMainBlock, /<ConfirmDialog[\s\S]*?onConfirm=\{disconnectMainStripe\}/);

	// Duplicate-call guard inside disconnectMainStripe
	const disconnectFnMatch = donateSource.match(
		/async function disconnectMainStripe\(\)\s*\{([\s\S]*?)\n\t\}\n/
	);
	assert.ok(disconnectFnMatch, 'Expected disconnectMainStripe function in donate/+page.svelte');
	assert.match(disconnectFnMatch[1], /if\s*\(disconnecting\)\s*return;/);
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

test('aborted or failed syncForSubmission clears preparedSignature so reverting to prior amount still re-syncs server PaymentIntent', async () => {
	const state = {
		recipientType: 'main',
		groupSlug: '',
		amount: 25,
		donorName: 'Taylor',
		donorEmail: 'taylor@example.com',
		donorMessage: '',
		requestAnonymity: false,
		donationEnabled: true
	};

	const updateGate = createDeferred();
	/** @type {Array<{ url: string, body: any, signal?: AbortSignal }>} */
	const calls = [];

	const coordinator = createDonationIntentCoordinator({
		getState: () => state,
		fetchImpl: async (url, init) => {
			const call = {
				url: String(url),
				body: JSON.parse(String(init?.body || '{}')),
				signal: init?.signal ?? undefined
			};
			calls.push(call);
			if (String(url) === '/api/donations/create-payment-intent') {
				return Response.json({
					ok: true,
					clientSecret: 'pi_sync_1_secret',
					paymentIntentId: 'pi_sync_1',
					connectedAccountId: 'acct_main',
					returnUrl: 'https://3fp.org/donate/success',
					publishableKey: 'pk_test_123'
				});
			}
			if (
				calls.filter((entry) => entry.url === '/api/donations/update-payment-intent').length === 1
			) {
				return updateGate.promise;
			}
			return Response.json({ ok: true, amountCents: Math.round(Number(call.body.amount) * 100) });
		}
	});

	const initial = await coordinator.createForSubmission(25);
	assert.equal(initial.paymentIntentId, 'pi_sync_1');
	assert.equal(initial.preparedAmount, '25.00');

	// Start updating to $50, then revert back to $25 while update-payment-intent is in flight
	state.amount = 50;
	const abortedSync = coordinator.syncForSubmission(50);
	assert.equal(calls.at(-1)?.url, '/api/donations/update-payment-intent');
	assert.equal(calls.at(-1)?.body.amount, 50);

	state.amount = 25;
	assert.equal(coordinator.handleStateChange(), 'invalidated');
	assert.equal(calls.at(-1)?.signal?.aborted, true);

	updateGate.resolve(Response.json({ ok: true, amountCents: 5000 }));
	await assert.rejects(abortedSync, /Donation details changed while updating payment details/);

	// preparedIntent is preserved for reuse, while preparedSignature was cleared so $25 MUST re-sync
	const afterAbort = coordinator.getInternalState();
	assert.equal(afterAbort.paymentIntentId, 'pi_sync_1');
	assert.equal(afterAbort.preparedSignature, '');
	assert.equal(afterAbort.preparedAmount, '');

	const resynced = await coordinator.syncForSubmission(25);
	assert.equal(calls.at(-1)?.url, '/api/donations/update-payment-intent');
	assert.equal(calls.at(-1)?.body.paymentIntentId, 'pi_sync_1');
	assert.equal(calls.at(-1)?.body.amount, 25);
	assert.equal(calls.at(-1)?.body.revision, 2);
	assert.equal(resynced.preparedAmount, '25.00');
	assert.equal(resynced.preparedSignature, buildPaymentSignature(state));
});

function createMockDonationPersistence({
	id = 'don_row_1',
	paymentIntentId = 'pi_server_order_1',
	clientSecret = 'pi_server_order_1_secret',
	connectedAccountId = 'acct_main',
	initialAmountCents = 2500,
	donorEmail = 'taylor@example.com'
} = {}) {
	const donationRow = {
		id,
		stripe_payment_intent_id: paymentIntentId,
		recipient_type: 'organization',
		recipient_display_name: '3 Feet Please',
		connected_account_id: connectedAccountId,
		amount_total_cents: initialAmountCents,
		currency: 'usd',
		donor_name: 'Taylor',
		donor_email: donorEmail,
		donor_message: null,
		donor_requested_anonymity: false,
		status: 'pending'
	};
	const stripeIntent = {
		id: paymentIntentId,
		client_secret: clientSecret,
		status: 'requires_payment_method',
		amount: initialAmountCents,
		receipt_email: donorEmail,
		metadata: {
			recipient_type: 'organization',
			recipient_name: '3 Feet Please',
			donor_name: 'Taylor',
			donor_email: donorEmail,
			donor_message: '',
			request_anonymity: '0',
			update_revision: '0'
		}
	};
	/** @type {Array<{ amount: number, revision: string }>} */
	const stripeWrites = [];
	/** @type {Array<{ amount_total_cents: number }>} */
	const dbWrites = [];
	/** @type {(() => Promise<void>) | null} */
	let onBeforeRetrieve = null;
	/** @type {((payload: any) => Promise<void>) | null} */
	let onBeforeStripeUpdate = null;

	const supabaseClient = {
		from(table) {
			if (table === 'profiles') {
				return {
					select() {
						return {
							async eq() {
								return { data: [], error: null };
							}
						};
					}
				};
			}
			assert.equal(table, 'donations');
			return {
				select() {
					return {
						eq(col, val) {
							return {
								async maybeSingle() {
									if (col === 'stripe_payment_intent_id') {
										if (val !== donationRow.stripe_payment_intent_id) {
											return { data: null, error: null };
										}
										return { data: { ...donationRow }, error: null };
									}
									if (col === 'id') {
										if (val !== donationRow.id) {
											return { data: null, error: null };
										}
										return { data: { ...donationRow }, error: null };
									}
									assert.fail(`Unexpected donations.select().eq column: ${col}`);
								}
							};
						}
					};
				},
				update(patch) {
					return {
						eq(col, val) {
							assert.equal(col, 'id');
							assert.equal(val, donationRow.id);
							const applyUpdate = () => {
								Object.assign(donationRow, patch);
								if ('amount_total_cents' in patch) {
									dbWrites.push({ amount_total_cents: patch.amount_total_cents });
								}
								return { data: { ...donationRow }, error: null };
							};
							let applied = null;
							const ensureApplied = () => {
								if (!applied) applied = applyUpdate();
								return applied;
							};
							return {
								then(onFulfilled, onRejected) {
									return Promise.resolve(ensureApplied()).then(onFulfilled, onRejected);
								},
								is() {
									return Promise.resolve(ensureApplied());
								},
								select() {
									return {
										async maybeSingle() {
											return ensureApplied();
										}
									};
								}
							};
						}
					};
				}
			};
		}
	};

	const stripeClient = {
		paymentIntents: {
			async retrieve(idArg) {
				assert.equal(idArg, stripeIntent.id);
				if (onBeforeRetrieve) {
					await onBeforeRetrieve();
				}
				return {
					...stripeIntent,
					metadata: { ...stripeIntent.metadata }
				};
			},
			async update(idArg, payload) {
				assert.equal(idArg, stripeIntent.id);
				if (onBeforeStripeUpdate) {
					await onBeforeStripeUpdate(payload);
				}
				stripeIntent.amount = payload.amount;
				stripeIntent.receipt_email = payload.receipt_email;
				stripeIntent.metadata = {
					...stripeIntent.metadata,
					...(payload.metadata || {})
				};
				stripeWrites.push({
					amount: payload.amount,
					revision: String(stripeIntent.metadata.update_revision || '')
				});
				return {
					...stripeIntent,
					metadata: { ...stripeIntent.metadata }
				};
			}
		}
	};

	return {
		donationRow,
		stripeIntent,
		stripeWrites,
		dbWrites,
		supabaseClient,
		stripeClient,
		/**
		 * @param {{
		 *   beforeRetrieve?: (() => Promise<void>) | null,
		 *   beforeStripeUpdate?: ((payload: any) => Promise<void>) | null
		 * }} [hooks]
		 */
		setHooks({ beforeRetrieve = null, beforeStripeUpdate = null } = {}) {
			onBeforeRetrieve = beforeRetrieve;
			onBeforeStripeUpdate = beforeStripeUpdate;
		}
	};
}

test('POST /api/donations/update-payment-intent cancels pre-write disconnects, serializes in-flight Stripe writes, and rejects stale revisions', async () => {
	const harness = await getDonateBrowserHarness();
	const [{ _createUpdateDonationPaymentIntentPost }, { updateDonationPaymentIntent }] =
		await Promise.all([
			harness.loadSsrModule('/src/routes/api/donations/update-payment-intent/+server.js'),
			harness.loadSsrModule('/src/lib/server/donations.js')
		]);

	// Case 1: Aborted request stalled before stripe.paymentIntents.update wakes up AFTER retry completes -> 0 stale writes
	const store1 = createMockDonationPersistence({
		paymentIntentId: 'pi_disconnect_prewrite',
		clientSecret: 'pi_disconnect_prewrite_secret'
	});
	const postHandler1 = _createUpdateDonationPaymentIntentPost({
		supabaseClient: store1.supabaseClient,
		stripeClient: store1.stripeClient
	});

	const firstRetrieveEntered = createDeferred();
	const releaseFirstRetrieve = createDeferred();
	let retrieveCalls1 = 0;
	store1.setHooks({
		beforeRetrieve: async () => {
			retrieveCalls1 += 1;
			if (retrieveCalls1 === 1) {
				firstRetrieveEntered.resolve(undefined);
				await releaseFirstRetrieve.promise;
			}
		}
	});

	const makeUpdateEvent = (body, signal, ip = '203.0.113.71') => ({
		request: new Request('https://3fp.org/api/donations/update-payment-intent', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
			signal
		}),
		getClientAddress: () => ip
	});

	const abortController1 = new AbortController();
	const staleResponsePromise = postHandler1(
		makeUpdateEvent(
			{
				paymentIntentId: 'pi_disconnect_prewrite',
				clientSecret: 'pi_disconnect_prewrite_secret',
				revision: 1,
				amount: 50,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			},
			abortController1.signal
		)
	);

	await firstRetrieveEntered.promise;
	abortController1.abort();
	const canceledRes = await staleResponsePromise;
	assert.equal(canceledRes.status, 499);

	// Client immediately retries at $25 (revision 2) while stalled retrieve #1 has NOT even resolved yet
	const retryRes = await postHandler1(
		makeUpdateEvent({
			paymentIntentId: 'pi_disconnect_prewrite',
			clientSecret: 'pi_disconnect_prewrite_secret',
			revision: 2,
			amount: 25,
			donorName: 'Taylor',
			donorEmail: 'taylor@example.com',
			donorMessage: '',
			requestAnonymity: false
		})
	);
	assert.equal(retryRes.status, 200);
	assert.deepEqual(await retryRes.json(), { ok: true, amountCents: 2500, revision: 2 });

	// Now wake up the stalled retrieve from aborted request #1: must perform ZERO additional Stripe/DB writes!
	releaseFirstRetrieve.resolve(undefined);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(store1.stripeWrites, [{ amount: 2500, revision: '2' }]);
	assert.deepEqual(store1.dbWrites, [{ amount_total_cents: 2500 }]);
	assert.equal(store1.stripeIntent.amount, 2500);
	assert.equal(store1.donationRow.amount_total_cents, 2500);

	// Case 2: Client disconnects AFTER stripe.paymentIntents.update($50) is already on the wire to Stripe,
	// and immediately dispatches $25 retry -> per-intent lock serializes $25 strictly after $50 finishes!
	const store2 = createMockDonationPersistence({
		paymentIntentId: 'pi_disconnect_midwrite',
		clientSecret: 'pi_disconnect_midwrite_secret'
	});
	const postHandler2 = _createUpdateDonationPaymentIntentPost({
		supabaseClient: store2.supabaseClient,
		stripeClient: store2.stripeClient
	});
	const midWriteEntered = createDeferred();
	const releaseMidWrite = createDeferred();
	let stripeUpdateCount2 = 0;
	store2.setHooks({
		beforeStripeUpdate: async () => {
			stripeUpdateCount2 += 1;
			if (stripeUpdateCount2 === 1) {
				midWriteEntered.resolve(undefined);
				await releaseMidWrite.promise;
			}
		}
	});

	const abortController2 = new AbortController();
	const inFlight50Promise = postHandler2(
		makeUpdateEvent(
			{
				paymentIntentId: 'pi_disconnect_midwrite',
				clientSecret: 'pi_disconnect_midwrite_secret',
				revision: 1,
				amount: 50,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			},
			abortController2.signal,
			'203.0.113.72'
		)
	);

	await midWriteEntered.promise;
	// Client aborts $50 request while Stripe write is in flight and immediately sends $25 retry (revision 2)
	abortController2.abort();
	const retry25Promise = postHandler2(
		makeUpdateEvent(
			{
				paymentIntentId: 'pi_disconnect_midwrite',
				clientSecret: 'pi_disconnect_midwrite_secret',
				revision: 2,
				amount: 25,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			},
			undefined,
			'203.0.113.72'
		)
	);

	// Let slow $50 Stripe write complete AFTER $25 retry was already submitted
	await new Promise((resolve) => setTimeout(resolve, 15));
	releaseMidWrite.resolve(undefined);

	const [abortedMidWriteRes, serializedRetryRes] = await Promise.all([
		inFlight50Promise,
		retry25Promise
	]);
	assert.equal(abortedMidWriteRes.status, 499);
	assert.equal(serializedRetryRes.status, 200);
	assert.deepEqual(await serializedRetryRes.json(), { ok: true, amountCents: 2500, revision: 2 });
	assert.deepEqual(store2.stripeWrites, [
		{ amount: 5000, revision: '1' },
		{ amount: 2500, revision: '2' }
	]);
	assert.deepEqual(store2.dbWrites, [{ amount_total_cents: 5000 }, { amount_total_cents: 2500 }]);
	assert.equal(store2.stripeIntent.amount, 2500);
	assert.equal(store2.stripeIntent.metadata.update_revision, '2');
	assert.equal(store2.donationRow.amount_total_cents, 2500);

	// Case 3: Out-of-order late arrival with lower revision (revision 1 arriving after revision 2 committed) -> 409, 0 writes
	const staleOutOfOrderResult = await updateDonationPaymentIntent({
		paymentIntentId: 'pi_disconnect_midwrite',
		clientSecret: 'pi_disconnect_midwrite_secret',
		revision: 1,
		amount: 50,
		donorName: 'Taylor',
		donorEmail: 'taylor@example.com',
		donorMessage: '',
		requestAnonymity: false,
		supabaseClient: store2.supabaseClient,
		stripeClient: store2.stripeClient
	});
	assert.equal(staleOutOfOrderResult.ok, false);
	assert.equal(staleOutOfOrderResult.status, 409);
	assert.equal(store2.stripeWrites.length, 2);
	assert.equal(store2.stripeIntent.amount, 2500);
	assert.equal(store2.donationRow.amount_total_cents, 2500);

	// Duplicate/replayed revision equal to currentRevision is also rejected with 409 and 0 writes
	const duplicateRevisionResult = await updateDonationPaymentIntent({
		paymentIntentId: 'pi_disconnect_midwrite',
		clientSecret: 'pi_disconnect_midwrite_secret',
		revision: 2,
		amount: 50,
		donorName: 'Taylor',
		donorEmail: 'taylor@example.com',
		donorMessage: '',
		requestAnonymity: false,
		supabaseClient: store2.supabaseClient,
		stripeClient: store2.stripeClient
	});
	assert.equal(duplicateRevisionResult.ok, false);
	assert.equal(duplicateRevisionResult.status, 409);
	assert.equal(store2.stripeWrites.length, 2);
	assert.equal(store2.stripeIntent.amount, 2500);
	assert.equal(store2.donationRow.amount_total_cents, 2500);

	// Case 4: Aborting a queued waiter (#2) while #1's Stripe write is still in flight must NOT evict the per-intent lock,
	// so a subsequent retry (#3) still waits for #1's Stripe + DB writes to settle before applying #3.
	const store3 = createMockDonationPersistence({
		paymentIntentId: 'pi_queued_abort_lock',
		clientSecret: 'pi_queued_abort_lock_secret'
	});
	const postHandler3 = _createUpdateDonationPaymentIntentPost({
		supabaseClient: store3.supabaseClient,
		stripeClient: store3.stripeClient
	});
	const firstWriteEntered3 = createDeferred();
	const releaseFirstWrite3 = createDeferred();
	let stripeUpdateCount3 = 0;
	store3.setHooks({
		beforeStripeUpdate: async () => {
			stripeUpdateCount3 += 1;
			if (stripeUpdateCount3 === 1) {
				firstWriteEntered3.resolve(undefined);
				await releaseFirstWrite3.promise;
			}
		}
	});

	const abortFirst3 = new AbortController();
	const req1Promise = postHandler3(
		makeUpdateEvent(
			{
				paymentIntentId: 'pi_queued_abort_lock',
				clientSecret: 'pi_queued_abort_lock_secret',
				revision: 1,
				amount: 50,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			},
			abortFirst3.signal,
			'203.0.113.73'
		)
	);
	await firstWriteEntered3.promise;
	abortFirst3.abort();

	// Queue #2 behind #1, then abort #2 while #1 is STILL in flight on Stripe
	const abortSecond3 = new AbortController();
	const req2Promise = postHandler3(
		makeUpdateEvent(
			{
				paymentIntentId: 'pi_queued_abort_lock',
				clientSecret: 'pi_queued_abort_lock_secret',
				revision: 2,
				amount: 75,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			},
			abortSecond3.signal,
			'203.0.113.73'
		)
	);
	await new Promise((resolve) => setTimeout(resolve, 10));
	abortSecond3.abort();
	const req2Res = await req2Promise;
	assert.equal(req2Res.status, 499);

	// Now #3 arrives while #1 is STILL in flight: #3 must wait for #1, never running concurrently
	const req3Promise = postHandler3(
		makeUpdateEvent(
			{
				paymentIntentId: 'pi_queued_abort_lock',
				clientSecret: 'pi_queued_abort_lock_secret',
				revision: 3,
				amount: 25,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			},
			undefined,
			'203.0.113.73'
		)
	);
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.equal(
		stripeUpdateCount3,
		1,
		'Retry #3 must remain queued behind in-flight #1 even after queued waiter #2 aborted'
	);

	releaseFirstWrite3.resolve(undefined);
	const [req1Res, req3Res] = await Promise.all([req1Promise, req3Promise]);
	assert.equal(req1Res.status, 499);
	assert.equal(req3Res.status, 200);
	assert.deepEqual(await req3Res.json(), { ok: true, amountCents: 2500, revision: 3 });
	assert.deepEqual(store3.stripeWrites, [
		{ amount: 5000, revision: '1' },
		{ amount: 2500, revision: '3' }
	]);
	assert.deepEqual(store3.dbWrites, [{ amount_total_cents: 5000 }, { amount_total_cents: 2500 }]);
	assert.equal(store3.stripeIntent.amount, 2500);
	assert.equal(store3.stripeIntent.metadata.update_revision, '3');
	assert.equal(store3.donationRow.amount_total_cents, 2500);

	// Case 5: Live Node HTTP socket disconnect (clientReq.destroy() via @sveltejs/kit/node getRequest + platform.req)
	// while Stripe write #1 ($50) is in flight, followed by HTTP retry #2 ($25) and finalizeDonationByPaymentIntentId
	const { getRequest } = await import('@sveltejs/kit/node');
	const { finalizeDonationByPaymentIntentId } = await harness.loadSsrModule(
		'/src/lib/server/donations.js'
	);
	const store4 = createMockDonationPersistence({
		paymentIntentId: 'pi_tcp_socket_disconnect',
		clientSecret: 'pi_tcp_socket_disconnect_secret'
	});
	const postHandler4 = _createUpdateDonationPaymentIntentPost({
		supabaseClient: store4.supabaseClient,
		stripeClient: store4.stripeClient
	});
	const tcpFirstWriteEntered = createDeferred();
	const releaseTcpFirstWrite = createDeferred();
	const tcpFirstSocketClosed = createDeferred();
	let tcpStripeUpdateCount = 0;
	store4.setHooks({
		beforeStripeUpdate: async () => {
			tcpStripeUpdateCount += 1;
			if (tcpStripeUpdateCount === 1) {
				tcpFirstWriteEntered.resolve(undefined);
				await releaseTcpFirstWrite.promise;
			}
		}
	});

	/** @type {number[]} */
	const observedServerStatuses = [];
	const tcpServer = http.createServer(async (req, res) => {
		if (observedServerStatuses.length === 0) {
			res.once('close', () => {
				if (!res.writableEnded) {
					tcpFirstSocketClosed.resolve(undefined);
				}
			});
		}
		const kitReq = await getRequest({
			base: 'http://127.0.0.1',
			request: req,
			response: res
		});
		const kitRes = await postHandler4({
			request: kitReq,
			platform: { req },
			getClientAddress: () => '203.0.113.74'
		});
		observedServerStatuses.push(kitRes.status);
		if (!res.writableEnded && !res.destroyed) {
			res.statusCode = kitRes.status;
			res.setHeader('content-type', 'application/json');
			res.end(await kitRes.text());
		}
	});
	await new Promise((resolveListen) =>
		tcpServer.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const tcpAddr = tcpServer.address();
	assert.ok(tcpAddr && typeof tcpAddr === 'object');
	try {
		const abortedClientReq = http.request({
			host: '127.0.0.1',
			port: tcpAddr.port,
			path: '/api/donations/update-payment-intent',
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		abortedClientReq.on('error', () => {});
		abortedClientReq.end(
			JSON.stringify({
				paymentIntentId: 'pi_tcp_socket_disconnect',
				clientSecret: 'pi_tcp_socket_disconnect_secret',
				revision: 1,
				amount: 50,
				donorName: 'Taylor',
				donorEmail: 'taylor@example.com',
				donorMessage: '',
				requestAnonymity: false
			})
		);

		await tcpFirstWriteEntered.promise;
		abortedClientReq.destroy();
		await tcpFirstSocketClosed.promise;

		const retryTcpPromise = fetch(
			`http://127.0.0.1:${tcpAddr.port}/api/donations/update-payment-intent`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json', connection: 'close' },
				body: JSON.stringify({
					paymentIntentId: 'pi_tcp_socket_disconnect',
					clientSecret: 'pi_tcp_socket_disconnect_secret',
					revision: 2,
					amount: 25,
					donorName: 'Taylor',
					donorEmail: 'taylor@example.com',
					donorMessage: '',
					requestAnonymity: false
				})
			}
		);
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.equal(
			tcpStripeUpdateCount,
			1,
			'TCP retry must stay queued behind disconnected request #1 while Stripe write #1 is on the wire'
		);

		releaseTcpFirstWrite.resolve(undefined);
		const retryTcpRes = await retryTcpPromise;
		assert.equal(retryTcpRes.status, 200);
		assert.deepEqual(await retryTcpRes.json(), { ok: true, amountCents: 2500, revision: 2 });
		assert.deepEqual(observedServerStatuses, [499, 200]);
		assert.deepEqual(store4.stripeWrites, [
			{ amount: 5000, revision: '1' },
			{ amount: 2500, revision: '2' }
		]);
		assert.equal(store4.stripeIntent.amount, 2500);
		assert.equal(store4.donationRow.amount_total_cents, 2500);

		// Finalization also serializes behind any in-flight updateDonationPaymentIntent on the same per-intent lock
		const finalizeGateEntered = createDeferred();
		const releaseFinalizeGate = createDeferred();
		let retrieveDuringFinalizeCount = 0;
		store4.donationRow.donor_receipt_sent_at = '2026-11-30T00:00:00.000Z';
		store4.donationRow.recipient_notice_sent_at = '2026-11-30T00:00:00.000Z';
		store4.setHooks({
			beforeRetrieve: async () => {
				if (store4.stripeIntent.status === 'succeeded') {
					retrieveDuringFinalizeCount += 1;
				}
			},
			beforeStripeUpdate: async () => {
				finalizeGateEntered.resolve(undefined);
				await releaseFinalizeGate.promise;
				store4.stripeIntent.status = 'succeeded';
				/** @type {any} */ (store4.stripeIntent).amount_received = 3500;
			}
		});
		const inFlight35Update = updateDonationPaymentIntent({
			paymentIntentId: 'pi_tcp_socket_disconnect',
			clientSecret: 'pi_tcp_socket_disconnect_secret',
			revision: 3,
			amount: 35,
			donorName: 'Taylor',
			donorEmail: 'taylor@example.com',
			donorMessage: '',
			requestAnonymity: false,
			supabaseClient: store4.supabaseClient,
			stripeClient: store4.stripeClient
		});
		await finalizeGateEntered.promise;
		const finalizedPromise = finalizeDonationByPaymentIntentId(
			'pi_tcp_socket_disconnect',
			async () => Response.json({ ok: true }),
			{
				supabaseClient: store4.supabaseClient,
				stripeClient: store4.stripeClient
			}
		);
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.equal(
			retrieveDuringFinalizeCount,
			0,
			'finalizeDonationByPaymentIntentId must wait for in-flight updateDonationPaymentIntent to release the per-intent lock'
		);
		releaseFinalizeGate.resolve(undefined);
		const [update35Result, finalized] = await Promise.all([inFlight35Update, finalizedPromise]);
		assert.equal(update35Result.ok, true);
		assert.equal(finalized.ok, true);
		assert.equal(retrieveDuringFinalizeCount, 1);
		assert.equal(finalized.donation?.amount_total_cents, 3500);
		assert.equal(finalized.donation?.status, 'paid');
	} finally {
		tcpServer.closeAllConnections?.();
		await new Promise((resolveClose) => tcpServer.close(() => resolveClose(undefined)));
	}
});

const ROOT_DIR = resolvePath(import.meta.dirname, '../../..');

const MOCK_STRIPE_JS_SOURCE = `(() => {
	const calls = (window.__STRIPE_CALLS = window.__STRIPE_CALLS || []);
	const cfg = (window.__STRIPE_MOCK_CONFIG = window.__STRIPE_MOCK_CONFIG || {
		submitOutcomes: [],
		confirmOutcomes: [],
		updateErrorOnce: null
	});
	window.__STRIPE_GATES = window.__STRIPE_GATES || {};
	window.__awaitStripeGate = (name) =>
		new Promise((resolve) => {
			window.__STRIPE_GATES[name] = resolve;
		});
	window.__releaseStripeGate = (name) => {
		const resolver = window.__STRIPE_GATES?.[name];
		if (resolver) {
			delete window.__STRIPE_GATES[name];
			resolver();
			return true;
		}
		return false;
	};

	function StripeMock(publishableKey, options = {}) {
		const stripeAccount = options?.stripeAccount || '';
		calls.push({ type: 'Stripe', publishableKey, stripeAccount });
		return {
			_registerWrapper() {},
			elements(elementsOptions = {}) {
				calls.push({ type: 'elements', stripeAccount, options: elementsOptions });
				return {
					create(elementType, createOptions = {}) {
						calls.push({ type: 'elements.create', stripeAccount, elementType, createOptions });
						let mountedButton = null;
						return {
							mount(target) {
								const host = typeof target === 'string' ? document.querySelector(target) : target;
								mountedButton = document.createElement('button');
								mountedButton.type = 'button';
								mountedButton.setAttribute('data-stripe-mock-account', stripeAccount || 'default');
								mountedButton.textContent = 'Stripe Card Element (' + stripeAccount + ')';
								host?.appendChild(mountedButton);
								calls.push({ type: 'paymentElement.mount', stripeAccount });
							},
							focus() {
								mountedButton?.focus();
								calls.push({ type: 'paymentElement.focus', stripeAccount });
							},
							update(elementUpdate = {}) {
								if (mountedButton && typeof elementUpdate?.readOnly === 'boolean') {
									mountedButton.disabled = elementUpdate.readOnly;
								}
								calls.push({ type: 'paymentElement.update', stripeAccount, elementUpdate });
							},
							destroy() {
								mountedButton?.remove();
								mountedButton = null;
								calls.push({ type: 'paymentElement.destroy', stripeAccount });
							}
						};
					},
					async update(updatePayload = {}) {
						calls.push({ type: 'elements.update', stripeAccount, updatePayload });
						if (cfg.pauseUpdateOnce) {
							cfg.pauseUpdateOnce = false;
							await window.__awaitStripeGate('elements.update');
						}
						if (cfg.updateErrorOnce) {
							const message = cfg.updateErrorOnce;
							cfg.updateErrorOnce = null;
							return { error: { message } };
						}
						return {};
					},
					async submit() {
						calls.push({ type: 'elements.submit', stripeAccount });
						if (cfg.pauseSubmitOnce) {
							cfg.pauseSubmitOnce = false;
							await window.__awaitStripeGate('elements.submit');
						}
						return cfg.submitOutcomes?.length ? cfg.submitOutcomes.shift() : {};
					}
				};
			},
			async confirmPayment(confirmArgs = {}) {
				calls.push({
					type: 'stripe.confirmPayment',
					stripeAccount,
					clientSecret: confirmArgs?.clientSecret || '',
					returnUrl: confirmArgs?.confirmParams?.return_url || ''
				});
				if (cfg.pauseConfirmOnce) {
					cfg.pauseConfirmOnce = false;
					await window.__awaitStripeGate('stripe.confirmPayment');
				}
				return cfg.confirmOutcomes?.length ? cfg.confirmOutcomes.shift() : {};
			}
		};
	}

	StripeMock.version = 'endive';
	window.Stripe = StripeMock;
})();`;

async function launchChromiumBrowser() {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

/** @type {Promise<{
 *   origin: string,
 *   browser: import('playwright').Browser | null,
 *   loadSsrModule: (moduleId: string) => Promise<Record<string, any>>,
 *   registerFixture: (data: Record<string, any>) => string,
 *   setApiHandler: (handler: ((record: { method: string, pathname: string, body: any, aborted: boolean, waitForAbort: Promise<void>, waitForAbortBounded: (ms?: number) => Promise<any> }, res: http.ServerResponse) => Promise<void> | void) | null) => void,
 *   apiRequests: Array<{ method: string, pathname: string, body: any, aborted: boolean, waitForAbort: Promise<void>, waitForAbortBounded: (ms?: number) => Promise<any> }>,
 *   close: () => Promise<void>
 * }> | null} */
let donateBrowserHarnessPromise = null;

async function getDonateBrowserHarness() {
	if (donateBrowserHarnessPromise) return donateBrowserHarnessPromise;

	donateBrowserHarnessPromise = (async () => {
		const sharedEnvModules = {
			'$app/env/private': `
				export const SUPABASE_URL = '';
				export const SUPABASE_SERVICE_ROLE_KEY = '';
				export const STRIPE_SECRET_KEY = '';
				export const STRIPE_CONNECT_CLIENT_ID = '';
				export const STRIPE_CONNECT_STATE_SECRET = '';
				export const TURNSTILE_ENABLED = '';
			`,
			'$app/env/public': `
				export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
				export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
				export const PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_integrated_123';
				export const PUBLIC_URL_BASE = 'https://3fp.org';
			`
		};

		const clientVirtualModules = {
			...sharedEnvModules,
			'$app/env': `export const browser = true; export const dev = false;`,
			'$app/environment': `export const browser = true; export const dev = false;`,
			'virtual:donate-harness-shell.svelte': `
				<script>
					import DonatePage from '/src/routes/donate/+page.svelte';
					let data = $state(window.__INITIAL_DONATE_DATA);
					window.__setDonatePageData = (nextData) => {
						data = nextData;
					};
					window.__patchDonatePrefill = (nextPrefill) => {
						data = {
							...data,
							prefill: {
								...(data?.prefill || {}),
								...nextPrefill
							}
						};
					};
				</script>
				<DonatePage {data} />
			`,
			'virtual:donate-harness-entry': `
				import { mount } from 'svelte';
				import '/src/app.css';
				import Shell from 'virtual:donate-harness-shell.svelte';
				try {
					mount(Shell, { target: document.getElementById('app') });
					window.__DONATE_HARNESS_READY = true;
				} catch (err) {
					window.__DONATE_BOOT_ERROR = String(err?.stack || err);
					window.__DONATE_HARNESS_READY = true;
				}
			`
		};

		const ssrVirtualModules = {
			...sharedEnvModules,
			'$app/env': `export const browser = false; export const dev = false;`,
			'$app/environment': `export const browser = false; export const dev = false;`
		};

		const buildCacheDir = fs.mkdtempSync(join(tmpdir(), 'vite-donate-build-test-'));
		const ssrCacheDir = fs.mkdtempSync(join(tmpdir(), 'vite-donate-ssr-test-'));

		const [buildResult, ssrVite, browser] = await Promise.all([
			buildVite({
				root: ROOT_DIR,
				cacheDir: buildCacheDir,
				configFile: false,
				logLevel: 'error',
				resolve: {
					alias: {
						'#lib': resolvePath(ROOT_DIR, 'src/lib')
					}
				},
				plugins: [
					{
						name: 'donate-virtual-client-harness',
						resolveId(id) {
							if (id in clientVirtualModules) return `\0${id}`;
							return null;
						},
						load(id) {
							if (id.startsWith('\0')) {
								const key = id.slice(1);
								if (key in clientVirtualModules) return clientVirtualModules[key];
							}
							return null;
						}
					},
					svelte({ preprocess: vitePreprocess() }),
					tailwindcss()
				],
				build: {
					write: false,
					minify: false,
					cssCodeSplit: false,
					rollupOptions: {
						input: 'virtual:donate-harness-entry',
						output: {
							codeSplitting: false,
							entryFileNames: 'donate-harness.js',
							assetFileNames: 'donate-harness.[ext]'
						}
					}
				}
			}),
			createViteServer({
				root: ROOT_DIR,
				cacheDir: ssrCacheDir,
				configFile: false,
				appType: 'custom',
				logLevel: 'error',
				resolve: {
					alias: {
						'#lib': resolvePath(ROOT_DIR, 'src/lib')
					}
				},
				optimizeDeps: {
					noDiscovery: true
				},
				plugins: [
					{
						name: 'donate-virtual-ssr-harness',
						resolveId(id) {
							if (id in ssrVirtualModules) return `\0${id}`;
							return null;
						},
						load(id) {
							if (id.startsWith('\0')) {
								const key = id.slice(1);
								if (key in ssrVirtualModules) return ssrVirtualModules[key];
							}
							return null;
						}
					},
					svelte({ preprocess: vitePreprocess() })
				],
				server: { middlewareMode: true, hmr: false, ws: false, watch: null }
			}),
			launchChromiumBrowser()
		]);

		const outputs = Array.isArray(buildResult)
			? buildResult[0].output
			: 'output' in buildResult
				? buildResult.output
				: [];

		let harnessJs = '';
		let harnessCss = '';
		for (const item of outputs) {
			if (item.type === 'chunk' && item.fileName === 'donate-harness.js') {
				harnessJs = item.code;
			} else if (item.type === 'asset' && item.fileName === 'donate-harness.css') {
				harnessCss =
					typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
			}
		}
		if (!harnessJs || !harnessCss) {
			throw new Error('Expected in-memory donate-harness.js and donate-harness.css build outputs');
		}

		const fixtures = new Map();
		let nextFixtureId = 1;
		/** @type {Array<{ method: string, pathname: string, body: any, aborted: boolean, waitForAbort: Promise<void>, waitForAbortBounded: (ms?: number) => Promise<any> }>} */
		const apiRequests = [];
		/** @type {((record: any, res: http.ServerResponse) => Promise<void> | void) | null} */
		let activeApiHandler = null;

		const server = http.createServer(async (req, res) => {
			try {
				const url = new URL(req.url || '/', 'http://127.0.0.1');
				if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
					const chunks = [];
					for await (const chunk of req) {
						chunks.push(Buffer.from(chunk));
					}
					const rawBody = Buffer.concat(chunks).toString('utf8');
					let parsedBody = {};
					try {
						parsedBody = rawBody ? JSON.parse(rawBody) : {};
					} catch {
						parsedBody = {};
					}
					const abortDeferred = createDeferred();
					const waitForAbortBounded = (ms = 10_000) =>
						Promise.race([
							abortDeferred.promise,
							new Promise((_, rejectTimeout) =>
								setTimeout(
									() =>
										rejectTimeout(new Error(`Timed out after ${ms}ms waiting for request abort`)),
									ms
								)
							)
						]);
					const record = {
						method: req.method,
						pathname: url.pathname,
						body: parsedBody,
						aborted: false,
						waitForAbort: abortDeferred.promise,
						waitForAbortBounded
					};
					const markAborted = () => {
						if (!res.writableEnded) {
							record.aborted = true;
							abortDeferred.resolve(undefined);
						}
					};
					req.on('aborted', markAborted);
					res.on('close', markAborted);
					apiRequests.push(record);

					if (activeApiHandler) {
						await activeApiHandler(record, res);
						return;
					}
					res.statusCode = 200;
					res.setHeader('content-type', 'application/json');
					res.end(
						JSON.stringify({
							ok: true,
							paymentIntentId: `pi_auto_${apiRequests.length}`,
							clientSecret: `pi_auto_${apiRequests.length}_secret`,
							connectedAccountId: 'acct_main',
							returnUrl: `${url.origin}/donate/success`,
							publishableKey: 'pk_test_integrated_123'
						})
					);
					return;
				}

				if (url.pathname === '/__donate-harness.js') {
					res.statusCode = 200;
					res.setHeader('content-type', 'application/javascript; charset=utf-8');
					res.end(harnessJs);
					return;
				}

				if (url.pathname === '/__donate-harness.css') {
					res.statusCode = 200;
					res.setHeader('content-type', 'text/css; charset=utf-8');
					res.end(harnessCss);
					return;
				}

				if (
					url.pathname === '/3fp-64.webp' ||
					url.pathname === '/3fp.png' ||
					url.pathname === '/logo.png'
				) {
					res.statusCode = 200;
					res.setHeader('content-type', 'image/svg+xml');
					res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
					return;
				}

				const fixtureId = url.searchParams.get('fixture') || '';
				if (fixtureId && fixtures.has(fixtureId)) {
					const initialData = fixtures.get(fixtureId);
					const serialized = JSON.stringify(initialData).replace(/</g, '\\u003c');
					const html = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__donate-harness.css" />
</head>
<body>
	<div id="app"></div>
	<script>window.__INITIAL_DONATE_DATA = ${serialized};</script>
	<script type="module" src="/__donate-harness.js"></script>
</body>
</html>`;
					res.statusCode = 200;
					res.setHeader('content-type', 'text/html; charset=utf-8');
					res.end(html);
					return;
				}

				res.statusCode = 404;
				res.end('Not found');
			} catch (err) {
				if (!res.writableEnded) {
					res.statusCode = 500;
					res.end(String(err?.stack || err));
				}
			}
		});

		await new Promise((resolveListen) =>
			server.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP port for donate test server');
		}

		return {
			origin: `http://127.0.0.1:${address.port}`,
			browser,
			loadSsrModule(moduleId) {
				return ssrVite.ssrLoadModule(moduleId);
			},
			registerFixture(data) {
				const id = String(nextFixtureId++);
				fixtures.set(id, data);
				return id;
			},
			setApiHandler(handler) {
				activeApiHandler = handler;
			},
			apiRequests,
			async close() {
				if (browser) {
					await browser.close().catch(() => {});
				}
				await ssrVite.close().catch(() => {});
				server.closeAllConnections?.();
				await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
				fs.rmSync(buildCacheDir, { recursive: true, force: true });
				fs.rmSync(ssrCacheDir, { recursive: true, force: true });
			}
		};
	})();

	return donateBrowserHarnessPromise;
}

after(async () => {
	if (donateBrowserHarnessPromise) {
		const harness = await donateBrowserHarnessPromise;
		await harness.close();
	}
});

function buildDonateFixtureData({
	recipientType = 'main',
	groupSlug = '',
	label = recipientType === 'group' ? `Group ${groupSlug}` : '3 Feet Please',
	connectedAccountId = recipientType === 'group'
		? `acct_${groupSlug.replace(/-/g, '_')}`
		: 'acct_main',
	publishableKey = 'pk_test_integrated_123',
	amount = 25,
	donorName = '',
	donorEmail = ''
} = {}) {
	return {
		publishableKey,
		connectedAccountId,
		taxNotice: 'Test tax notice.',
		showManageMain: false,
		canceled: false,
		stripeStatus: '',
		stripeReason: '',
		prefill: {
			amount,
			donorName,
			donorEmail
		},
		recipient: {
			type: recipientType,
			label,
			claimed: true,
			donationEnabled: true,
			accountConnected: true,
			accountReady: true,
			...(recipientType === 'group' ? { group: { slug: groupSlug, name: label } } : {})
		}
	};
}

async function openDonateFixturePage(harness, initialData, setupRoutes) {
	const context = await harness.browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	/** @type {string[]} */
	const pageErrors = [];
	page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
	if (setupRoutes) {
		await setupRoutes(page);
	} else {
		await page.route('https://js.stripe.com/**', (route) =>
			route.fulfill({
				status: 200,
				contentType: 'application/javascript',
				body: MOCK_STRIPE_JS_SOURCE
			})
		);
	}

	const fixtureId = harness.registerFixture(initialData);
	await page.goto(`${harness.origin}/donate?fixture=${fixtureId}`, {
		waitUntil: 'domcontentloaded'
	});
	await page.waitForFunction(
		() => /** @type {any} */ (window).__DONATE_HARNESS_READY === true,
		null,
		{
			timeout: 30_000
		}
	);
	const bootError = await page.evaluate(
		() => /** @type {any} */ (window).__DONATE_BOOT_ERROR || ''
	);
	assert.equal(bootError, '');

	return { context, page, pageErrors };
}

test('integrated Stripe Elements flow enforces payment review gate on first-time mount inside startCheckout and confirms on second submit', async (t) => {
	const harness = await getDonateBrowserHarness();
	if (!harness.browser) {
		t.skip('No Chromium executable available for integrated Stripe Elements test');
		return;
	}

	harness.apiRequests.length = 0;
	harness.setApiHandler((record, res) => {
		res.statusCode = 200;
		res.setHeader('content-type', 'application/json');
		res.end(
			JSON.stringify({
				ok: true,
				paymentIntentId: 'pi_gate_1',
				clientSecret: 'pi_gate_1_secret',
				connectedAccountId: 'acct_main',
				returnUrl: `${harness.origin}/donate/success`,
				publishableKey: 'pk_test_integrated_123'
			})
		);
	});

	// Fail initial background Stripe.js script load + 1 automatic @stripe/stripe-js retry so form starts with !paymentFormReady
	let stripeScriptRequests = 0;
	const { context, page, pageErrors } = await openDonateFixturePage(
		harness,
		buildDonateFixtureData({ amount: 25 }),
		async (p) => {
			await p.route('https://js.stripe.com/**', (route) => {
				stripeScriptRequests += 1;
				if (stripeScriptRequests <= 2) {
					return route.abort('failed');
				}
				return route.fulfill({
					status: 200,
					contentType: 'application/javascript',
					body: MOCK_STRIPE_JS_SOURCE
				});
			});
		}
	);

	try {
		await page.waitForFunction(
			() => document.body.textContent?.includes('Failed to load Stripe.js'),
			null,
			{ timeout: 20_000 }
		);
		assert.equal(harness.apiRequests.length, 0, 'Passive load must make 0 intent requests');

		await page.setViewportSize({ width: 1280, height: 1400 });
		await page.getByRole('button', { name: '$50', exact: true }).click();
		// Type all but the final TLD characters, measure the visible submit button without scroll
		// shifts, finish typing 'om', and click Submit directly from #donor_email so Playwright
		// never spends >450ms scrolling/waiting on rAF stability before pointerdown.
		const submitLocator = page.locator('button[type="submit"]');
		await submitLocator.scrollIntoViewIfNeeded();
		await page.locator('#donor_email').fill('gate@example.c');
		await page.keyboard.press('End');
		const submitBox = await submitLocator.boundingBox();
		assert.ok(submitBox, 'Expected visible submit button bounding box');
		await page.keyboard.type('om');

		// First submit directly from #donor_email while !paymentFormReady hits the payment review gate: mounts, focuses, and pauses!
		await page.mouse.click(submitBox.x + submitBox.width / 2, submitBox.y + submitBox.height / 2);
		await page.waitForFunction(
			() =>
				document.body.textContent?.includes(
					'Secure payment form loaded below. Enter your payment details and submit again to complete your donation.'
				),
			null,
			{ timeout: 20_000 }
		);

		assert.equal(
			harness.apiRequests.length,
			0,
			'Payment review gate must pause before creating a PaymentIntent'
		);
		const gateCalls = await page.evaluate(() => /** @type {any} */ (window).__STRIPE_CALLS);
		assert.equal(
			gateCalls.some(
				(entry) => entry.type === 'paymentElement.mount' && entry.stripeAccount === 'acct_main'
			),
			true
		);
		assert.equal(
			gateCalls.some((entry) => entry.type === 'paymentElement.focus'),
			true,
			'Payment review gate should focus the newly mounted Payment Element'
		);
		assert.equal(
			gateCalls.some(
				(entry) => entry.type === 'elements.submit' || entry.type === 'stripe.confirmPayment'
			),
			false
		);

		// Second submit after reviewing card form creates PaymentIntent for $50 and calls stripe.confirmPayment
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.some(
					(entry) => entry.type === 'stripe.confirmPayment'
				),
			null,
			{ timeout: 20_000 }
		);

		assert.equal(harness.apiRequests.length, 1);
		assert.equal(harness.apiRequests[0].pathname, '/api/donations/create-payment-intent');
		assert.equal(harness.apiRequests[0].body.amount, 50);
		assert.equal(harness.apiRequests[0].body.donorEmail, 'gate@example.com');

		const confirmCall = await page.evaluate(() =>
			/** @type {any} */ (window).__STRIPE_CALLS.find(
				(entry) => entry.type === 'stripe.confirmPayment'
			)
		);
		assert.equal(confirmCall.stripeAccount, 'acct_main');
		assert.equal(confirmCall.clientSecret, 'pi_gate_1_secret');
		assert.deepEqual(pageErrors, []);
	} finally {
		harness.setApiHandler(null);
		await context.close();
	}
});

test('integrated Stripe Elements flow handles amount and recipient changes while Stripe.js is loading', async (t) => {
	const harness = await getDonateBrowserHarness();
	if (!harness.browser) {
		t.skip('No Chromium executable available for integrated Stripe Elements test');
		return;
	}

	harness.apiRequests.length = 0;
	harness.setApiHandler((record, res) => {
		res.statusCode = 200;
		res.setHeader('content-type', 'application/json');
		res.end(
			JSON.stringify({
				ok: true,
				paymentIntentId: `pi_${record.body.group || 'main'}_${record.body.amount}`,
				clientSecret: `pi_${record.body.group || 'main'}_${record.body.amount}_secret`,
				connectedAccountId: `acct_${String(record.body.group || 'main').replace(/-/g, '_')}`,
				returnUrl: `${harness.origin}/donate/success`,
				publishableKey: 'pk_test_integrated_123'
			})
		);
	});

	// Hold Stripe.js script download open so we can change amount AND switch recipient mid-load
	const scriptGate = createDeferred();
	let scriptRequested = false;
	const { context, page, pageErrors } = await openDonateFixturePage(
		harness,
		buildDonateFixtureData({
			recipientType: 'group',
			groupSlug: 'group-a',
			label: 'Group Alpha',
			connectedAccountId: 'acct_group_a',
			amount: 25,
			donorEmail: 'loader@example.com'
		}),
		async (p) => {
			await p.route('https://js.stripe.com/**', async (route) => {
				scriptRequested = true;
				await scriptGate.promise;
				await route.fulfill({
					status: 200,
					contentType: 'application/javascript',
					body: MOCK_STRIPE_JS_SOURCE
				});
			});
		}
	);

	try {
		await page.waitForFunction(
			() => document.body.textContent?.includes('Loading secure payment form…'),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(scriptRequested, true);

		// 1. Change amount from $25 -> $100 while Stripe.js is still downloading
		await page.getByRole('button', { name: '$100' }).click();

		// 2. Switch recipient from group-a -> group-b while Stripe.js is still downloading
		await page.evaluate(
			(nextData) => /** @type {any} */ (window).__setDonatePageData(nextData),
			buildDonateFixtureData({
				recipientType: 'group',
				groupSlug: 'group-b',
				label: 'Group Bravo',
				connectedAccountId: 'acct_group_b',
				amount: 100,
				donorEmail: 'loader@example.com'
			})
		);

		// Release Stripe.js download
		scriptGate.resolve(undefined);

		await page.waitForSelector('[data-stripe-mock-account="acct_group_b"]', { timeout: 10_000 });
		assert.equal(
			await page.locator('[data-stripe-mock-account="acct_group_a"]').count(),
			0,
			'Superseded group-a recipient must never mount its Payment Element'
		);
		assert.equal(harness.apiRequests.length, 0, 'Passive Stripe.js load must make 0 intent calls');

		const stripeCallsAfterMount = await page.evaluate(
			() => /** @type {any} */ (window).__STRIPE_CALLS
		);
		const mountedElements = stripeCallsAfterMount.filter((entry) => entry.type === 'elements');
		assert.equal(mountedElements.length, 1);
		assert.equal(mountedElements[0].stripeAccount, 'acct_group_b');
		assert.equal(mountedElements[0].options.amount, 10000);

		// Submit on Group Bravo and verify it creates and confirms $100 for group-b
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.some(
					(entry) => entry.type === 'stripe.confirmPayment'
				),
			null,
			{ timeout: 10_000 }
		);

		assert.equal(harness.apiRequests.length, 1);
		assert.equal(
			harness.apiRequests[0].pathname,
			'/api/groups/group-b/donate/create-payment-intent'
		);
		assert.equal(harness.apiRequests[0].body.group, 'group-b');
		assert.equal(harness.apiRequests[0].body.amount, 100);

		const confirmCall = await page.evaluate(() =>
			/** @type {any} */ (window).__STRIPE_CALLS.find(
				(entry) => entry.type === 'stripe.confirmPayment'
			)
		);
		assert.equal(confirmCall.stripeAccount, 'acct_group_b');
		assert.equal(confirmCall.clientSecret, 'pi_group-b_100_secret');
		assert.deepEqual(pageErrors, []);
	} finally {
		harness.setApiHandler(null);
		await context.close();
	}
});

test('integrated Stripe Elements flow aborts in-flight intent creation on amount or recipient changes, preserves review gate, and submits updated target cleanly', async (t) => {
	const harness = await getDonateBrowserHarness();
	if (!harness.browser) {
		t.skip('No Chromium executable available for integrated Stripe Elements test');
		return;
	}

	harness.apiRequests.length = 0;
	const firstIntentEntered = createDeferred();
	const thirdIntentEntered = createDeferred();

	harness.setApiHandler(async (record, res) => {
		if (harness.apiRequests.length === 1) {
			firstIntentEntered.resolve(undefined);
			await record.waitForAbortBounded().catch(() => {});
			if (!res.writableEnded) res.destroy();
			return;
		}
		if (harness.apiRequests.length === 3) {
			thirdIntentEntered.resolve(undefined);
			await record.waitForAbortBounded().catch(() => {});
			if (!res.writableEnded) res.destroy();
			return;
		}
		res.statusCode = 200;
		res.setHeader('content-type', 'application/json');
		res.end(
			JSON.stringify({
				ok: true,
				paymentIntentId: `pi_${record.body.group}_${record.body.amount}`,
				clientSecret: `pi_${record.body.group}_${record.body.amount}_secret`,
				connectedAccountId: `acct_${String(record.body.group).replace(/-/g, '_')}`,
				returnUrl: `${harness.origin}/donate/success?group=${record.body.group}`,
				publishableKey: 'pk_test_integrated_123'
			})
		);
	});

	const { context, page, pageErrors } = await openDonateFixturePage(
		harness,
		buildDonateFixtureData({
			recipientType: 'group',
			groupSlug: 'group-a',
			label: 'Group Alpha',
			connectedAccountId: 'acct_group_a',
			amount: 25,
			donorEmail: 'inflight@example.com'
		})
	);

	try {
		await page.waitForSelector('[data-stripe-mock-account="acct_group_a"]', { timeout: 10_000 });

		// Part 1: Amount changes ($25 -> $75) while group-a create-payment-intent is in flight
		await page.locator('button[type="submit"]').click();
		await firstIntentEntered.promise;
		assert.equal(harness.apiRequests.length, 1);
		assert.equal(harness.apiRequests[0].body.amount, 25);

		await page.evaluate(() => /** @type {any} */ (window).__patchDonatePrefill({ amount: 75 }));
		await harness.apiRequests[0].waitForAbortBounded();
		assert.equal(harness.apiRequests[0].aborted, true, 'In-flight $25 request must be aborted');

		await page.waitForFunction(
			() =>
				document.body.textContent?.includes(
					'Donation details changed while preparing payment. Please review and submit again.'
				),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(
			await page.evaluate(() =>
				/** @type {any} */ (window).__STRIPE_CALLS.some(
					(entry) => entry.type === 'stripe.confirmPayment'
				)
			),
			false,
			'Must keep payment review gate and never call confirmPayment after mid-flight amount change'
		);
		assert.equal(
			await page.evaluate(() =>
				/** @type {any} */ (window).__STRIPE_CALLS.some(
					(entry) => entry.type === 'elements.update' && entry.updatePayload?.amount === 7500
				)
			),
			true,
			'Elements must sync to 7500 cents after mid-flight amount change'
		);

		// Re-submitting after review confirms $75 for group-a
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.some(
					(entry) =>
						entry.type === 'stripe.confirmPayment' && entry.clientSecret === 'pi_group-a_75_secret'
				),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests[1].body.amount, 75);

		// Part 2: Recipient changes (group-a -> group-b) while a fresh create-payment-intent is in flight
		// Reset stored intent via donor change? No: force a new recipient after starting a fresh group-a checkout on a clean page state:
		await page.evaluate(
			(nextData) => /** @type {any} */ (window).__setDonatePageData(nextData),
			buildDonateFixtureData({
				recipientType: 'group',
				groupSlug: 'group-c',
				label: 'Group Charlie',
				connectedAccountId: 'acct_group_c',
				amount: 40,
				donorEmail: 'inflight@example.com'
			})
		);
		await page.waitForSelector('[data-stripe-mock-account="acct_group_c"]', { timeout: 10_000 });

		await page.locator('button[type="submit"]').click();
		await thirdIntentEntered.promise;
		assert.equal(
			harness.apiRequests[2].pathname,
			'/api/groups/group-c/donate/create-payment-intent'
		);

		// Switch recipient to group-d while group-c intent creation is still in flight!
		await page.evaluate(
			(nextData) => /** @type {any} */ (window).__setDonatePageData(nextData),
			buildDonateFixtureData({
				recipientType: 'group',
				groupSlug: 'group-d',
				label: 'Group Delta',
				connectedAccountId: 'acct_group_d',
				amount: 40,
				donorEmail: 'inflight@example.com'
			})
		);

		await harness.apiRequests[2].waitForAbortBounded();
		assert.equal(harness.apiRequests[2].aborted, true, 'group-c in-flight intent must abort');
		await page.waitForSelector('[data-stripe-mock-account="acct_group_d"]', { timeout: 10_000 });
		assert.equal(await page.locator('[data-stripe-mock-account="acct_group_c"]').count(), 0);
		assert.equal(
			await page.locator('button[type="submit"]').isDisabled(),
			false,
			'Submit button on new recipient must not remain stuck disabled'
		);
		assert.equal(
			await page.evaluate(() =>
				/** @type {any} */ (window).__STRIPE_CALLS.some(
					(entry) =>
						entry.stripeAccount === 'acct_group_c' && entry.type === 'stripe.confirmPayment'
				)
			),
			false
		);

		// Submitting on group-d creates and confirms group-d's PaymentIntent
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.some(
					(entry) =>
						entry.type === 'stripe.confirmPayment' &&
						entry.stripeAccount === 'acct_group_d' &&
						entry.clientSecret === 'pi_group-d_40_secret'
				),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(
			harness.apiRequests[3].pathname,
			'/api/groups/group-d/donate/create-payment-intent'
		);
		assert.deepEqual(pageErrors, []);
	} finally {
		harness.setApiHandler(null);
		await context.close();
	}
});

test('integrated Stripe Elements flow handles create-payment-intent failure, card-decline retry without duplicate intents, and amount-updated retry', async (t) => {
	const harness = await getDonateBrowserHarness();
	if (!harness.browser) {
		t.skip('No Chromium executable available for integrated Stripe Elements test');
		return;
	}

	harness.apiRequests.length = 0;
	let failFirstCreate = true;
	const pausedUpdateEntered = createDeferred();
	const releaseLateFirstStripeWrite = createDeferred();
	const fourthUpdateReceived = createDeferred();
	let pauseFirstUpdate = true;
	const retryStore = createMockDonationPersistence({
		paymentIntentId: 'pi_retry_reuse_1',
		clientSecret: 'pi_retry_reuse_1_secret',
		initialAmountCents: 2500,
		donorEmail: 'retry@example.com'
	});
	retryStore.setHooks({
		beforeStripeUpdate: async () => {
			if (pauseFirstUpdate) {
				pauseFirstUpdate = false;
				pausedUpdateEntered.resolve(undefined);
				await releaseLateFirstStripeWrite.promise;
			}
		}
	});
	const { _createUpdateDonationPaymentIntentPost } = await harness.loadSsrModule(
		'/src/routes/api/donations/update-payment-intent/+server.js'
	);
	const realUpdatePostHandler = _createUpdateDonationPaymentIntentPost({
		supabaseClient: retryStore.supabaseClient,
		stripeClient: retryStore.stripeClient
	});

	harness.setApiHandler(async (record, res) => {
		if (record.pathname === '/api/donations/create-payment-intent') {
			if (failFirstCreate) {
				failFirstCreate = false;
				res.statusCode = 500;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ error: 'Temporary Stripe outage.' }));
				return;
			}
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					paymentIntentId: 'pi_retry_reuse_1',
					clientSecret: 'pi_retry_reuse_1_secret',
					connectedAccountId: 'acct_main',
					returnUrl: `${harness.origin}/donate/success`,
					publishableKey: 'pk_test_integrated_123'
				})
			);
			return;
		}

		if (record.pathname === '/api/donations/update-payment-intent') {
			if (harness.apiRequests.length === 4) {
				fourthUpdateReceived.resolve(undefined);
			}
			const disconnectController = new AbortController();
			if (record.aborted) {
				disconnectController.abort();
			} else {
				record.waitForAbort.then(() => disconnectController.abort());
			}
			const kitResponse = await realUpdatePostHandler({
				request: new Request(`${harness.origin}${record.pathname}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(record.body),
					signal: disconnectController.signal
				}),
				platform: { res },
				getClientAddress: () => '203.0.113.79'
			});
			if (!res.writableEnded && !res.destroyed) {
				res.statusCode = kitResponse.status;
				res.setHeader('content-type', 'application/json');
				res.end(await kitResponse.text());
			}
		}
	});

	const { context, page, pageErrors } = await openDonateFixturePage(
		harness,
		buildDonateFixtureData({
			amount: 10,
			donorEmail: 'retry@example.com'
		})
	);

	try {
		await page.waitForSelector('[data-stripe-mock-account="acct_main"]', { timeout: 10_000 });
		await page.getByRole('button', { name: '$25', exact: true }).click();

		// Configure confirmPayment: 1st call declines, subsequent calls succeed
		await page.evaluate(() => {
			/** @type {any} */ (window).__STRIPE_MOCK_CONFIG.confirmOutcomes = [
				{ error: { message: 'Your card was declined.' } },
				{},
				{}
			];
		});

		// 1. First submit hits HTTP 500 on create-payment-intent
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() => document.body.textContent?.includes('Temporary Stripe outage.'),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests.length, 1);

		// 2. Retry creates pi_retry_reuse_1 and calls confirmPayment, which returns card decline
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() => document.body.textContent?.includes('Your card was declined.'),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests.length, 2);

		// 3. Retry with unchanged $25 reuses pi_retry_reuse_1 with ZERO new create/update API calls!
		await page.evaluate(() => {
			/** @type {any} */ (window).__STRIPE_MOCK_CONFIG.confirmOutcomes = [
				{ error: { message: 'Insufficient funds.' } },
				{}
			];
		});
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() => document.body.textContent?.includes('Insufficient funds.'),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(
			harness.apiRequests.length,
			2,
			'Unchanged retry after card decline must reuse existing PaymentIntent with 0 API calls'
		);

		// 4. Change amount $25 -> $50, submit, then revert to $25 while update-payment-intent is in flight;
		// next submit at $25 MUST re-sync update-payment-intent before confirmPayment!
		await page.getByRole('button', { name: '$50' }).click();
		await page.locator('button[type="submit"]').click();
		await pausedUpdateEntered.promise;
		assert.equal(harness.apiRequests.length, 3);
		assert.equal(harness.apiRequests[2].pathname, '/api/donations/update-payment-intent');
		assert.equal(harness.apiRequests[2].body.amount, 50);

		await page.evaluate(() => /** @type {any} */ (window).__patchDonatePrefill({ amount: 25 }));
		await harness.apiRequests[2].waitForAbortBounded();
		assert.equal(harness.apiRequests[2].aborted, true);
		await page.waitForFunction(
			() =>
				document.body.textContent?.includes(
					'Donation details changed while updating payment details. Please review and submit again.'
				),
			null,
			{ timeout: 10_000 }
		);

		// Submit at $25: server still has the aborted $50 Stripe write in flight!
		// Release the slow $50 Stripe write AFTER the $25 retry arrives on the server and verify
		// per-intent serialization keeps final Stripe + donations state at $25 (revision 2).
		await page.locator('button[type="submit"]').click();
		await Promise.race([
			fourthUpdateReceived.promise,
			new Promise((_, rejectTimeout) =>
				setTimeout(
					() => rejectTimeout(new Error('Timed out waiting for fourth update request')),
					20_000
				)
			)
		]);
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(harness.apiRequests.length, 4);
		assert.equal(harness.apiRequests[2].body.revision, 1);
		assert.equal(harness.apiRequests[3].body.revision, 2);
		releaseLateFirstStripeWrite.resolve(undefined);

		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.filter(
					(entry) => entry.type === 'stripe.confirmPayment'
				).length === 3,
			null,
			{ timeout: 20_000 }
		);
		assert.equal(harness.apiRequests[3].pathname, '/api/donations/update-payment-intent');
		assert.equal(harness.apiRequests[3].body.paymentIntentId, 'pi_retry_reuse_1');
		assert.equal(harness.apiRequests[3].body.amount, 25);
		assert.deepEqual(retryStore.stripeWrites, [
			{ amount: 5000, revision: '1' },
			{ amount: 2500, revision: '2' }
		]);
		assert.equal(retryStore.stripeIntent.amount, 2500);
		assert.equal(retryStore.stripeIntent.metadata.update_revision, '2');
		assert.equal(retryStore.donationRow.amount_total_cents, 2500);
		assert.deepEqual(pageErrors, []);
	} finally {
		harness.setApiHandler(null);
		await context.close();
	}
});

test('integrated Stripe Elements flow deduplicates overlapping submits and protects edits before redirect', async (t) => {
	const harness = await getDonateBrowserHarness();
	if (!harness.browser) {
		t.skip('No Chromium executable available for integrated Stripe Elements test');
		return;
	}

	harness.apiRequests.length = 0;
	const firstCreateEntered = createDeferred();
	const releaseFirstCreate = createDeferred();
	const secondCreateEntered = createDeferred();

	harness.setApiHandler(async (record, res) => {
		if (record.pathname.endsWith('/create-payment-intent')) {
			if (harness.apiRequests.length === 1) {
				firstCreateEntered.resolve(undefined);
				await releaseFirstCreate.promise;
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(
					JSON.stringify({
						ok: true,
						paymentIntentId: 'pi_overlap_1',
						clientSecret: 'pi_overlap_1_secret',
						connectedAccountId: 'acct_main',
						returnUrl: `${harness.origin}/donate/success?flow=overlap`,
						publishableKey: 'pk_test_integrated_123'
					})
				);
				return;
			}
			if (harness.apiRequests.length === 3) {
				secondCreateEntered.resolve(undefined);
				await record.waitForAbortBounded().catch(() => {});
				if (!res.writableEnded) res.destroy();
				return;
			}
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					paymentIntentId: 'pi_edited_before_redirect',
					clientSecret: 'pi_edited_before_redirect_secret',
					connectedAccountId: 'acct_main',
					returnUrl: `${harness.origin}/donate/success?flow=edited`,
					publishableKey: 'pk_test_integrated_123'
				})
			);
			return;
		}

		if (record.pathname === '/api/donations/update-payment-intent') {
			res.statusCode = 200;
			res.setHeader('content-type', 'application/json');
			res.end(
				JSON.stringify({
					ok: true,
					amountCents: Math.round(Number(record.body.amount) * 100)
				})
			);
		}
	});

	const { context, page, pageErrors } = await openDonateFixturePage(
		harness,
		buildDonateFixtureData({
			amount: 25,
			donorName: 'Ada Lovelace',
			donorEmail: 'ada@example.com'
		})
	);

	try {
		await page.waitForSelector('[data-stripe-mock-account="acct_main"]', { timeout: 10_000 });

		// Configure 1st confirmPayment to decline so we can also test pre-redirect edits + retry,
		// and 2nd confirmPayment to succeed (simulating pending browser redirect).
		await page.evaluate(() => {
			/** @type {any} */ (window).__STRIPE_MOCK_CONFIG.confirmOutcomes = [
				{ error: { message: 'Card declined; try another card.' } },
				{},
				{}
			];
		});

		// 1. Overlapping submits while create-payment-intent is in flight:
		// Dispatch multiple form submit events back-to-back while request #1 is pending.
		await page.locator('button[type="submit"]').click();
		await firstCreateEntered.promise;
		await page.evaluate(() => {
			const form = document.querySelector('form');
			form?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
			form?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
		});
		assert.equal(
			harness.apiRequests.length,
			1,
			'Overlapping submits must not trigger duplicate create-payment-intent calls'
		);

		releaseFirstCreate.resolve(undefined);
		await page.waitForFunction(
			() => document.body.textContent?.includes('Card declined; try another card.'),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(
			await page.evaluate(
				() =>
					/** @type {any} */ (window).__STRIPE_CALLS.filter(
						(entry) => entry.type === 'elements.submit'
					).length
			),
			1,
			'Overlapping submits must call elements.submit only once'
		);

		// 2. Edits before redirect after decline: edit amount ($25 -> $50), donor name, email, message, and anonymity
		await page.getByRole('button', { name: '$50' }).click();
		await page.locator('#donor_name').fill('Grace Hopper');
		await page.locator('#donor_email').fill('grace@example.com');
		await page.locator('#donor_message').fill('Safe streets for every rider');
		await page.locator('input[type="checkbox"]').check();

		// Pause confirmPayment to verify inputs are locked while confirmingPayment is active
		await page.evaluate(() => {
			/** @type {any} */ (window).__STRIPE_MOCK_CONFIG.pauseConfirmOnce = true;
		});

		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__STRIPE_GATES?.['stripe.confirmPayment']),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests.length, 2);
		assert.equal(harness.apiRequests[1].pathname, '/api/donations/update-payment-intent');
		assert.deepEqual(harness.apiRequests[1].body, {
			paymentIntentId: 'pi_overlap_1',
			clientSecret: 'pi_overlap_1_secret',
			revision: 1,
			amount: 50,
			donorName: 'Grace Hopper',
			donorEmail: 'grace@example.com',
			donorMessage: 'Safe streets for every rider',
			requestAnonymity: true
		});
		assert.equal(
			await page.locator('#donor_email').isDisabled(),
			true,
			'Donor email must be locked once stripe.confirmPayment starts'
		);

		// Release confirmPayment (resolves {} with no error -> form enters redirecting lock!)
		await page.evaluate(() =>
			/** @type {any} */ (window).__releaseStripeGate('stripe.confirmPayment')
		);
		await page.waitForFunction(
			() => document.querySelector('button[type="submit"]')?.textContent?.includes('Redirecting…'),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(
			await page.locator('button[type="submit"]').isDisabled(),
			true,
			'Submit button must remain locked while browser redirect to return_url is pending'
		);
		assert.equal(
			await page.locator('#donor_email').isDisabled(),
			true,
			'Donor inputs must remain locked while browser redirect to return_url is pending'
		);
		assert.equal(
			await page.locator('[data-stripe-mock-account="acct_main"]').isDisabled(),
			true,
			'Stripe Payment Element must remain readOnly while browser redirect to return_url is pending'
		);

		// Overlapping submit during pending redirect must be ignored completely
		await page.evaluate(() => {
			const form = document.querySelector('form');
			form?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
		});
		assert.equal(harness.apiRequests.length, 2);

		// 3. Mid-flight donor edit before confirmPayment/redirect on a fresh recipient:
		// editing #donor_email while create-payment-intent is in flight aborts the request and blocks confirmPayment/redirect!
		await page.evaluate(
			(nextData) => /** @type {any} */ (window).__setDonatePageData(nextData),
			buildDonateFixtureData({
				recipientType: 'group',
				groupSlug: 'group-edit',
				label: 'Group Edit',
				connectedAccountId: 'acct_group_edit',
				amount: 35,
				donorEmail: 'before-edit@example.com'
			})
		);
		await page.waitForSelector('[data-stripe-mock-account="acct_group_edit"]', { timeout: 10_000 });

		await page.locator('button[type="submit"]').click();
		await secondCreateEntered.promise;
		assert.equal(harness.apiRequests.length, 3);
		assert.equal(harness.apiRequests[2].body.donorEmail, 'before-edit@example.com');

		// Edit #donor_email in the live DOM while create-payment-intent is in flight!
		await page.locator('#donor_email').fill('after-edit@example.com');
		await harness.apiRequests[2].waitForAbortBounded();
		assert.equal(harness.apiRequests[2].aborted, true);

		await page.waitForFunction(
			() =>
				document.body.textContent?.includes(
					'Donation details changed while preparing payment. Please review and submit again.'
				),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(
			await page.evaluate(() =>
				/** @type {any} */ (window).__STRIPE_CALLS.some(
					(entry) =>
						entry.type === 'stripe.confirmPayment' && entry.stripeAccount === 'acct_group_edit'
				)
			),
			false,
			'Mid-flight donor email edit must block confirmPayment and prevent redirect with stale receipt email'
		);

		// Re-submitting after reviewing sends the edited email and confirms cleanly
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.some(
					(entry) =>
						entry.type === 'stripe.confirmPayment' && entry.stripeAccount === 'acct_group_edit'
				),
			null,
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests.length, 4);
		assert.equal(harness.apiRequests[3].body.donorEmail, 'after-edit@example.com');
		assert.deepEqual(pageErrors, []);
	} finally {
		harness.setApiHandler(null);
		await context.close();
	}
});

test('compact mobile header, collapsible optional details, prefill auto-expand, and desktop layout regression check', async () => {
	const harness = await getDonateBrowserHarness();

	// 1. Mobile viewports: 320x568, 375x667, 390x844
	for (const viewport of [
		{ width: 320, height: 568 },
		{ width: 375, height: 667 },
		{ width: 390, height: 844 }
	]) {
		const { context, page, pageErrors } = await openDonateFixturePage(
			harness,
			buildDonateFixtureData({
				recipientType: 'main',
				amount: 25
			})
		);
		try {
			await page.setViewportSize(viewport);
			await page.waitForSelector('[data-stripe-mock-account="acct_main"]', { timeout: 10_000 });

			// Compact header visible; form heading stays in mobile accessibility tree via sr-only while desktop intro copy/tax notice stay hidden
			await page.locator('#donate-heading').waitFor({ state: 'visible' });
			assert.match(
				(await page.locator('#donate-heading').innerText()).trim(),
				/Support 3 Feet Please/i
			);
			const mobileFormHeading = page.getByRole('heading', { name: 'Donation form', level: 2 });
			assert.equal(await mobileFormHeading.count(), 1);
			assert.equal(await mobileFormHeading.getAttribute('id'), 'donation-form-heading');
			assert.equal(
				await page.getByRole('region', { name: 'Donation form' }).count(),
				1,
				'Expected donation form section landmark to resolve accessible name on mobile'
			);
			const mobileHeadingBox = await page.locator('#donation-form-heading').boundingBox();
			assert.ok(
				mobileHeadingBox && mobileHeadingBox.width <= 1 && mobileHeadingBox.height <= 1,
				`Expected #donation-form-heading to stay visually sr-only on mobile, got ${JSON.stringify(mobileHeadingBox)}`
			);
			assert.equal(
				await page
					.locator('section[aria-labelledby="donation-form-heading"] > div > div')
					.first()
					.locator('p', { hasText: 'EIN 99-3658890' })
					.isVisible(),
				false,
				'Expected desktop tax notice to stay hidden on mobile'
			);

			// 01 / Choose your amount (USD) and first row ($10, $25, $50) sit well above the fold
			// (leaving room for the ~73px site navbar in full app layout)
			const amountLabelBox = await page.locator('label[for="donation_amount"]').boundingBox();
			assert.ok(amountLabelBox, 'Expected amount label bounding box');
			assert.ok(
				amountLabelBox.y + amountLabelBox.height <= viewport.height - 73,
				`Expected amount label above fold at ${viewport.width}x${viewport.height}, got bottom=${amountLabelBox.y + amountLabelBox.height}`
			);

			for (const presetText of ['$10', '$25', '$50']) {
				const btn = page.locator('button[type="button"]', { hasText: presetText }).first();
				const box = await btn.boundingBox();
				assert.ok(box, `Expected bounding box for ${presetText}`);
				assert.ok(
					box.height >= 44,
					`Expected >=44px touch target for ${presetText}, got ${box.height}`
				);
				assert.ok(
					box.y + box.height <= viewport.height - 73,
					`Expected ${presetText} above fold at ${viewport.width}x${viewport.height}, got bottom=${box.y + box.height}`
				);
			}

			// Optional details collapsed by default on mobile; email stays visible
			const toggleBtn = page.locator('button[aria-controls="optional-donor-details"]');
			assert.equal(await toggleBtn.isVisible(), true);
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
			const toggleBox = await toggleBtn.boundingBox();
			assert.ok(toggleBox && toggleBox.height >= 44, 'Expected >=44px touch target on disclosure');
			assert.equal(await page.locator('#donor_email').isVisible(), true);
			assert.equal(await page.locator('#donor_name').isVisible(), false);
			assert.equal(await page.locator('#donor_message').isVisible(), false);
			assert.equal(await page.locator('input[type="checkbox"]').isVisible(), false);

			// Submit button touch target >= 44px and mobile tax notice sits below it
			const submitBtn = page.locator('button[type="submit"]');
			const submitBox = await submitBtn.boundingBox();
			assert.ok(submitBox && submitBox.height >= 44, 'Expected >=44px touch target on submit');
			const mobileTaxNotice = page.locator('form p', { hasText: 'EIN 99-3658890' });
			assert.equal(await mobileTaxNotice.isVisible(), true);
			const taxBox = await mobileTaxNotice.boundingBox();
			assert.ok(taxBox && taxBox.y >= submitBox.y + submitBox.height - 1);

			// Expanding optional details reveals fields without resetting form values or Stripe state
			await page.locator('#donor_email').fill('rider@example.com');
			await page.locator('button[type="button"]', { hasText: '$50' }).first().click();
			await toggleBtn.click();
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
			assert.equal(await page.locator('#donor_name').isVisible(), true);
			assert.equal(await page.locator('#donor_message').isVisible(), true);
			assert.equal(await page.locator('input[type="checkbox"]').isVisible(), true);
			assert.equal(await page.locator('#donor_email').inputValue(), 'rider@example.com');
			assert.equal(await page.locator('#donation_amount').inputValue(), '50');
			assert.equal(await page.locator('[data-stripe-mock-account="acct_main"]').isVisible(), true);

			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}

	// 2. Prefilled donorName (/donate?name=Alex) auto-expands optional details on mobile
	{
		const { context, page, pageErrors } = await openDonateFixturePage(
			harness,
			buildDonateFixtureData({
				recipientType: 'main',
				donorName: 'Alex'
			})
		);
		try {
			await page.setViewportSize({ width: 375, height: 667 });
			const toggleBtn = page.locator('button[aria-controls="optional-donor-details"]');
			assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
			assert.equal(await page.locator('#donor_name').isVisible(), true);
			assert.equal(await page.locator('#donor_name').inputValue(), 'Alex');
			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}

	// 3. Group recipient shows group heading and group tax notice below form on mobile
	{
		const { context, page, pageErrors } = await openDonateFixturePage(harness, {
			...buildDonateFixtureData({
				recipientType: 'group',
				groupSlug: 'desert-wheelmen',
				label: 'Desert Wheelmen'
			}),
			taxNotice:
				'This donation goes directly to the selected group. Contact the group directly to confirm.'
		});
		try {
			await page.setViewportSize({ width: 390, height: 844 });
			assert.match(
				(await page.locator('#donate-heading').innerText()).trim(),
				/Support Desert Wheelmen/i
			);
			const groupTaxNotice = page.locator('form p', {
				hasText: 'This donation goes directly to the selected group.'
			});
			assert.equal(await groupTaxNotice.isVisible(), true);
			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}

	// 4. Desktop (1280x800): full hero, two-column layout, and expanded side-by-side donor fields
	{
		const { context, page, pageErrors } = await openDonateFixturePage(
			harness,
			buildDonateFixtureData({
				recipientType: 'main',
				amount: 25
			})
		);
		try {
			await page.setViewportSize({ width: 1280, height: 800 });
			await page.waitForSelector('[data-stripe-mock-account="acct_main"]', { timeout: 10_000 });

			assert.match(
				(await page.locator('#donate-heading').innerText()).trim(),
				/Every ride counts/i
			);
			assert.equal(await page.locator('#donation-form-heading').isVisible(), true);
			assert.match(
				(await page.locator('#donation-form-heading').innerText()).trim(),
				/Support 3 Feet Please/i
			);
			assert.equal(
				await page.locator('button[aria-controls="optional-donor-details"]').isVisible(),
				false
			);
			assert.equal(await page.locator('#donor_name').isVisible(), true);
			assert.equal(await page.locator('#donor_email').isVisible(), true);
			assert.equal(await page.locator('#donor_message').isVisible(), true);
			assert.equal(await page.locator('input[type="checkbox"]').isVisible(), true);

			// Name and Email sit side-by-side in the same row on desktop
			const nameBox = await page.locator('#donor_name').boundingBox();
			const emailBox = await page.locator('#donor_email').boundingBox();
			assert.ok(nameBox && emailBox, 'Expected bounding boxes for name and email on desktop');
			assert.ok(
				Math.abs(nameBox.y - emailBox.y) <= 2,
				`Expected Name and Email on same row on desktop, got name.y=${nameBox.y}, email.y=${emailBox.y}`
			);
			assert.ok(
				nameBox.x < emailBox.x,
				`Expected Name to the left of Email on desktop, got name.x=${nameBox.x}, email.x=${emailBox.x}`
			);

			// Mobile tax notice inside form is hidden on desktop
			assert.equal(await page.locator('form p', { hasText: 'EIN 99-3658890' }).isVisible(), false);
			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}
});

test('donate form preserves keyboard and forced-colors focus outlines, live-region roles, and invalid-field ARIA bindings', async () => {
	const harness = await getDonateBrowserHarness();

	// 1. Keyboard :focus-visible outlines (standard + forced-colors), $ prefix aria-hidden, and invalid-field ARIA toggling
	{
		const { context, page, pageErrors } = await openDonateFixturePage(
			harness,
			buildDonateFixtureData({
				recipientType: 'main',
				amount: 25
			})
		);
		try {
			await page.setViewportSize({ width: 1280, height: 800 });
			await page.waitForSelector('[data-stripe-mock-account="acct_main"]', { timeout: 10_000 });

			// Decorative $ prefix next to #donation_amount is hidden from assistive technology
			const currencyPrefix = page
				.locator('#donation_amount')
				.locator('xpath=preceding-sibling::span[1]');
			assert.equal(await currencyPrefix.getAttribute('aria-hidden'), 'true');
			assert.equal((await currencyPrefix.textContent())?.trim(), '$');

			// All four form inputs expose visible :focus-visible outlines in both default and forced-colors modes
			const focusableInputIds = ['donation_amount', 'donor_email', 'donor_name', 'donor_message'];
			const assertInputFocusVisible = async (modeLabel) => {
				for (const inputId of focusableInputIds) {
					const focusState = await page.evaluate((id) => {
						const el = document.getElementById(id);
						if (!el) return null;
						const focusable = Array.from(
							document.querySelectorAll('button, input, textarea, select, a[href]')
						).filter(
							(node) =>
								node instanceof HTMLElement &&
								!node.hasAttribute('disabled') &&
								node.tabIndex >= 0 &&
								node.offsetParent !== null
						);
						const idx = focusable.indexOf(el);
						return {
							found: true,
							prevIndex: idx > 0 ? idx - 1 : -1
						};
					}, inputId);
					assert.ok(focusState?.found, `Expected #${inputId} to exist (${modeLabel})`);

					// Focus previous interactive control and press Tab so :focus-visible activates via keyboard
					await page.evaluate((id) => {
						const el = document.getElementById(id);
						if (!el) return;
						const focusable = Array.from(
							document.querySelectorAll('button, input, textarea, select, a[href]')
						).filter(
							(node) =>
								node instanceof HTMLElement &&
								!node.hasAttribute('disabled') &&
								node.tabIndex >= 0 &&
								node.offsetParent !== null
						);
						const idx = focusable.indexOf(el);
						const prev = idx > 0 ? focusable[idx - 1] : null;
						if (prev instanceof HTMLElement) {
							prev.focus();
						}
					}, inputId);
					await page.keyboard.press('Tab');

					const metrics = await page.evaluate((id) => {
						const el = document.getElementById(id);
						if (!el) return null;
						const style = getComputedStyle(el);
						return {
							isActive: document.activeElement === el,
							matchesFocusVisible: el.matches(':focus-visible'),
							outlineStyle: style.outlineStyle,
							outlineWidth: style.outlineWidth
						};
					}, inputId);
					assert.ok(metrics, `Expected focus metrics for #${inputId} (${modeLabel})`);
					assert.equal(
						metrics.isActive,
						true,
						`Expected #${inputId} active after Tab (${modeLabel})`
					);
					assert.equal(
						metrics.matchesFocusVisible,
						true,
						`Expected #${inputId} to match :focus-visible (${modeLabel})`
					);
					assert.notEqual(
						metrics.outlineStyle,
						'none',
						`Expected visible outlineStyle on #${inputId} (${modeLabel})`
					);
					assert.notEqual(
						metrics.outlineWidth,
						'0px',
						`Expected non-zero outlineWidth on #${inputId} (${modeLabel})`
					);
				}
			};

			await assertInputFocusVisible('default');
			await page.emulateMedia({ forcedColors: 'active' });
			await assertInputFocusVisible('forced-colors');
			await page.emulateMedia({ forcedColors: 'none' });

			// Initially, no error banner is mounted and neither field has aria-invalid or aria-describedby
			assert.equal(await page.locator('#donation-form-error').count(), 0);
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-invalid'), null);
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-describedby'), null);
			assert.equal(await page.locator('#donor_email').getAttribute('aria-invalid'), null);
			assert.equal(await page.locator('#donor_email').getAttribute('aria-describedby'), null);

			// Invalid email (passes native type="email" in Chromium, fails app validation) sets role="alert" + aria-invalid + aria-describedby
			await page.locator('#donor_email').fill('rider@invalid');
			await page.locator('button[type="submit"]').click();
			const errorBanner = page.locator('#donation-form-error');
			await errorBanner.waitFor({ state: 'visible' });
			assert.equal(await errorBanner.getAttribute('role'), 'alert');
			assert.equal(await page.locator('#donor_email').getAttribute('aria-invalid'), 'true');
			assert.equal(
				await page.locator('#donor_email').getAttribute('aria-describedby'),
				'donation-form-error'
			);
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-invalid'), null);
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-describedby'), null);

			// Editing #donor_email clears aria-invalid and aria-describedby immediately
			await page.locator('#donor_email').fill('rider@example.com');
			assert.equal(await page.locator('#donor_email').getAttribute('aria-invalid'), null);
			assert.equal(await page.locator('#donor_email').getAttribute('aria-describedby'), null);

			// Invalid amount sets aria-invalid and aria-describedby on #donation_amount
			await page.locator('#donation_amount').fill('0');
			await page.evaluate(() => {
				const form = document.querySelector('form');
				form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
			});
			await errorBanner.waitFor({ state: 'visible' });
			assert.equal(await errorBanner.getAttribute('role'), 'alert');
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-invalid'), 'true');
			assert.equal(
				await page.locator('#donation_amount').getAttribute('aria-describedby'),
				'donation-form-error'
			);
			assert.equal(await page.locator('#donor_email').getAttribute('aria-invalid'), null);
			assert.equal(await page.locator('#donor_email').getAttribute('aria-describedby'), null);

			// Editing #donation_amount clears aria-invalid and aria-describedby
			await page.locator('#donation_amount').fill('25');
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-invalid'), null);
			assert.equal(await page.locator('#donation_amount').getAttribute('aria-describedby'), null);

			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}

	// 2. Live-region roles on canceled, Stripe connected, Stripe error, loading, and success banners
	{
		const { context, page, pageErrors } = await openDonateFixturePage(harness, {
			...buildDonateFixtureData({ recipientType: 'main', amount: 25 }),
			canceled: true,
			stripeStatus: 'connected',
			publishableKey: ''
		});
		try {
			await page.setViewportSize({ width: 1280, height: 800 });
			const canceledBanner = page.locator('[role="status"]', {
				hasText: 'Checkout was canceled. No donation was charged.'
			});
			assert.equal(await canceledBanner.count(), 1);
			const connectedBanner = page.locator('[role="status"]', {
				hasText: 'Stripe account connected successfully.'
			});
			assert.equal(await connectedBanner.count(), 1);
			const loadingNotice = page.locator('form p[role="status"]', {
				hasText: 'Enter your email above or submit below to load the secure card form.'
			});
			assert.equal(await loadingNotice.count(), 1);
			const submitNotice = page.locator('form p[role="status"]', {
				hasText: "Stripe's secure card form loads once you enter your email or continue."
			});
			assert.equal(await submitNotice.count(), 1);
			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}

	{
		const { context, page, pageErrors } = await openDonateFixturePage(harness, {
			...buildDonateFixtureData({ recipientType: 'main', amount: 25 }),
			stripeStatus: 'error',
			stripeReason: 'oauth_denied'
		});
		try {
			await page.setViewportSize({ width: 1280, height: 800 });
			const stripeErrorBanner = page.locator('[role="alert"]', {
				hasText: 'Stripe connection failed. Reason: oauth_denied'
			});
			assert.equal(await stripeErrorBanner.count(), 1);
			assert.deepEqual(pageErrors, []);
		} finally {
			await context.close();
		}
	}
});

test('admin main Stripe disconnect opens ConfirmDialog, cancels without posting, and handles busy and error states', async (t) => {
	const harness = await getDonateBrowserHarness();
	if (!harness.browser) {
		t.skip('No Chromium executable available for admin Stripe disconnect dialog test');
		return;
	}

	harness.apiRequests.length = 0;
	const disconnectGate = createDeferred();
	const disconnectEntered = createDeferred();
	harness.setApiHandler(async (record, res) => {
		if (record.pathname === '/api/donations/connect/disconnect') {
			disconnectEntered.resolve(undefined);
			await disconnectGate.promise;
			res.statusCode = 500;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ error: 'Stripe disconnect failed temporarily.' }));
			return;
		}
		res.statusCode = 200;
		res.setHeader('content-type', 'application/json');
		res.end(JSON.stringify({ ok: true }));
	});

	const { context, page, pageErrors } = await openDonateFixturePage(harness, {
		...buildDonateFixtureData({
			recipientType: 'main',
			connectedAccountId: 'acct_main_org_123',
			amount: 25
		}),
		showManageMain: true
	});

	try {
		await page.setViewportSize({ width: 1280, height: 900 });
		const adminSection = page.locator('section[aria-labelledby="admin-stripe-heading"]');
		const disconnectBtn = adminSection.getByRole('button', { name: 'Disconnect', exact: true });
		await disconnectBtn.waitFor({ state: 'visible' });

		// 1. Clicking Disconnect opens ConfirmDialog without posting to /api/donations/connect/disconnect
		await disconnectBtn.click();
		const dialog = page.locator('dialog.confirm-dialog[open]');
		await dialog.waitFor({ state: 'visible' });
		assert.equal(
			harness.apiRequests.filter((r) => r.pathname === '/api/donations/connect/disconnect').length,
			0,
			'Opening ConfirmDialog must not post to /api/donations/connect/disconnect'
		);

		const dialogText = (await dialog.textContent()) || '';
		assert.match(dialogText, /Disconnect main Stripe account\?/);
		assert.match(dialogText, /Public donations on the Donate page will be disabled immediately/);
		assert.match(dialogText, /acct_main_org_123/);

		// Cancel button receives initial focus
		const cancelBtn = dialog.getByRole('button', { name: 'Cancel', exact: true });
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Cancel',
			null,
			{ timeout: 5_000 }
		);

		// 2. Clicking Cancel closes dialog without posting and restores focus to Disconnect
		await cancelBtn.click();
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(
			harness.apiRequests.filter((r) => r.pathname === '/api/donations/connect/disconnect').length,
			0
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Disconnect',
			null,
			{ timeout: 5_000 }
		);

		// 3. Pressing Escape closes dialog without posting and restores focus to Disconnect
		await disconnectBtn.click();
		await dialog.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(
			harness.apiRequests.filter((r) => r.pathname === '/api/donations/connect/disconnect').length,
			0
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Disconnect',
			null,
			{ timeout: 5_000 }
		);

		// 4. Clicking the backdrop closes dialog without posting and restores focus to Disconnect
		await disconnectBtn.click();
		await dialog.waitFor({ state: 'visible' });
		await page.mouse.click(4, 4);
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(
			harness.apiRequests.filter((r) => r.pathname === '/api/donations/connect/disconnect').length,
			0
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Disconnect',
			null,
			{ timeout: 5_000 }
		);

		// 5. Confirming posts { recipient: 'main' }, holds busy state until settled, and closes cleanly on error for retry
		await disconnectBtn.click();
		await dialog.waitFor({ state: 'visible' });
		const confirmBtn = dialog.getByRole('button', { name: 'Disconnect Stripe', exact: true });
		await confirmBtn.click();
		await disconnectEntered.promise;

		const disconnectRequests = harness.apiRequests.filter(
			(r) => r.pathname === '/api/donations/connect/disconnect'
		);
		assert.equal(disconnectRequests.length, 1);
		assert.deepEqual(disconnectRequests[0].body, { recipient: 'main' });

		// While busy, Escape must not dismiss the dialog
		await page.keyboard.press('Escape');
		assert.equal(await dialog.count(), 1);
		assert.equal(await dialog.isVisible(), true);

		// Finish with an error response: dialog closes cleanly, error alert shows, and retry can reopen the dialog
		disconnectGate.resolve(undefined);
		await dialog.waitFor({ state: 'hidden' });
		const errorBanner = page.locator('#donation-form-error');
		await errorBanner.waitFor({ state: 'visible' });
		assert.match((await errorBanner.textContent()) || '', /Stripe disconnect failed temporarily\./);
		assert.equal(await disconnectBtn.isDisabled(), false);

		await disconnectBtn.click();
		await dialog.waitFor({ state: 'visible' });
		await cancelBtn.click();
		await dialog.waitFor({ state: 'hidden' });

		assert.deepEqual(pageErrors, []);
	} finally {
		harness.setApiHandler(null);
		await context.close();
	}
});
