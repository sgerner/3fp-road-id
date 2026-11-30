import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { resolve as resolvePath } from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { compile, parse } from 'svelte/compiler';
import { createServer as createViteServer } from 'vite';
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
	assert.equal(resynced.preparedAmount, '25.00');
	assert.equal(resynced.preparedSignature, buildPaymentSignature(state));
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
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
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
 *   registerFixture: (data: Record<string, any>) => string,
 *   setApiHandler: (handler: ((record: { method: string, pathname: string, body: any, aborted: boolean, waitForAbort: Promise<void>, waitForAbortBounded: (ms?: number) => Promise<any> }, res: http.ServerResponse) => Promise<void> | void) | null) => void,
 *   apiRequests: Array<{ method: string, pathname: string, body: any, aborted: boolean, waitForAbort: Promise<void>, waitForAbortBounded: (ms?: number) => Promise<any> }>,
 *   close: () => Promise<void>
 * }> | null} */
let donateBrowserHarnessPromise = null;

async function getDonateBrowserHarness() {
	if (donateBrowserHarnessPromise) return donateBrowserHarnessPromise;

	donateBrowserHarnessPromise = (async () => {
		const cacheParent = resolvePath(ROOT_DIR, '.cache');
		fs.mkdirSync(cacheParent, { recursive: true });
		const viteCacheDir = fs.mkdtempSync(resolvePath(cacheParent, 'vite-donate-test-'));

		const virtualModules = {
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

		const fixtures = new Map();
		let nextFixtureId = 1;
		/** @type {Array<{ method: string, pathname: string, body: any, aborted: boolean, waitForAbort: Promise<void>, waitForAbortBounded: (ms?: number) => Promise<any> }>} */
		const apiRequests = [];
		/** @type {((record: any, res: http.ServerResponse) => Promise<void> | void) | null} */
		let activeApiHandler = null;
		/** @type {import('vite').ViteDevServer | null} */
		let vite = null;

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

				if (!vite) {
					res.statusCode = 503;
					res.end('Vite not ready');
					return;
				}

				const fixtureId = url.searchParams.get('fixture') || '';
				if (fixtureId && fixtures.has(fixtureId)) {
					const initialData = fixtures.get(fixtureId);
					const serialized = JSON.stringify(initialData).replace(/</g, '\\u003c');
					const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body>
	<div id="app"></div>
	<script>window.__INITIAL_DONATE_DATA = ${serialized};</script>
	<script type="module" src="/@id/__x00__virtual:donate-harness-entry"></script>
</body>
</html>`;
					const html = await vite.transformIndexHtml(url.pathname, rawHtml);
					res.statusCode = 200;
					res.setHeader('content-type', 'text/html; charset=utf-8');
					res.end(html);
					return;
				}

				vite.middlewares(req, res);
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

		vite = await createViteServer({
			root: ROOT_DIR,
			cacheDir: viteCacheDir,
			publicDir: resolvePath(ROOT_DIR, 'static'),
			configFile: false,
			appType: 'custom',
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolvePath(ROOT_DIR, 'src/lib')
				}
			},
			optimizeDeps: {
				entries: ['src/routes/donate/+page.svelte']
			},
			plugins: [
				{
					name: 'donate-virtual-harness',
					resolveId(id) {
						if (id in virtualModules) return `\0${id}`;
						return null;
					},
					load(id) {
						if (id.startsWith('\0')) {
							const key = id.slice(1);
							if (key in virtualModules) return virtualModules[key];
						}
						return null;
					}
				},
				svelte({ preprocess: vitePreprocess() }),
				tailwindcss()
			],
			server: { middlewareMode: true, hmr: { server }, watch: null }
		});

		const browser = await launchChromiumBrowser();

		return {
			origin: `http://127.0.0.1:${address.port}`,
			browser,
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
				if (vite) {
					await vite.close().catch(() => {});
				}
				server.closeAllConnections?.();
				await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
				fs.rmSync(viteCacheDir, { recursive: true, force: true });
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
	for (let attempt = 0; attempt < 3; attempt += 1) {
		let saw504 = false;
		const onResponse = (res) => {
			if (res.status() === 504) saw504 = true;
		};
		page.on('response', onResponse);
		await page.goto(`${harness.origin}/donate?fixture=${fixtureId}`, {
			waitUntil: 'domcontentloaded'
		});
		page.off('response', onResponse);
		if (saw504) continue;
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
		break;
	}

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
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests.length, 0, 'Passive load must make 0 intent requests');

		await page.getByRole('button', { name: '$50', exact: true }).click();
		await page.locator('#donor_email').click();
		await page.locator('#donor_email').pressSequentially('gate@example.com');

		// First submit directly from #donor_email while !paymentFormReady hits the payment review gate: mounts, focuses, and pauses!
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				document.body.textContent?.includes(
					'Secure payment form loaded below. Enter your payment details and submit again to complete your donation.'
				),
			null,
			{ timeout: 10_000 }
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
			{ timeout: 10_000 }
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
	let pauseFirstUpdate = true;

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
			if (pauseFirstUpdate) {
				pauseFirstUpdate = false;
				pausedUpdateEntered.resolve(undefined);
				await record.waitForAbortBounded().catch(() => {});
				if (!res.writableEnded) res.destroy();
				return;
			}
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

		// Submit at $25: must call update-payment-intent(amount: 25) on pi_retry_reuse_1 and confirm!
		await page.locator('button[type="submit"]').click();
		await page.waitForFunction(
			() =>
				/** @type {any} */ (window).__STRIPE_CALLS?.filter(
					(entry) => entry.type === 'stripe.confirmPayment'
				).length === 3,
			null,
			{ timeout: 10_000 }
		);
		assert.equal(harness.apiRequests.length, 4);
		assert.equal(harness.apiRequests[3].pathname, '/api/donations/update-payment-intent');
		assert.equal(harness.apiRequests[3].body.paymentIntentId, 'pi_retry_reuse_1');
		assert.equal(harness.apiRequests[3].body.amount, 25);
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
