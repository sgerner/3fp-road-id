import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
	DEFAULT_DONATION_AMOUNT,
	resolveDonationGroupSlug,
	resolveDonationPrefill,
	resolveDonationPrefillAmount
} from '../donations/constants.js';
import {
	createElementsAmountSync,
	normalizeElementsAmountUpdateError
} from '../donations/elementsAmountSync.js';

function createDeferred() {
	/** @type {() => void} */
	let resolve = () => {};
	/** @type {(reason?: unknown) => void} */
	let reject = () => {};
	/** @type {Promise<void>} */
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const donatePageServerSource = fs.readFileSync(
	new URL('../../routes/donate/+page.server.js', import.meta.url),
	'utf8'
);
const groupDonatePageServerSource = fs.readFileSync(
	new URL('../../routes/groups/[slug]/donate/+page.server.js', import.meta.url),
	'utf8'
);
const donationRoutesServerSource = fs.readFileSync(
	new URL('./donationRoutes.js', import.meta.url),
	'utf8'
);
const donatePageSvelteSource = fs.readFileSync(
	new URL('../../routes/donate/+page.svelte', import.meta.url),
	'utf8'
);
const donationsServerSource = fs.readFileSync(new URL('./donations.js', import.meta.url), 'utf8');

test('resolveDonationPrefillAmount defaults missing, blank, non-positive, and non-numeric inputs to 25', () => {
	assert.equal(DEFAULT_DONATION_AMOUNT, 25);
	assert.equal(resolveDonationPrefillAmount(null), 25);
	assert.equal(resolveDonationPrefillAmount(undefined), 25);
	assert.equal(resolveDonationPrefillAmount(''), 25);
	assert.equal(resolveDonationPrefillAmount('   '), 25);
	assert.equal(resolveDonationPrefillAmount('0'), 25);
	assert.equal(resolveDonationPrefillAmount(0), 25);
	assert.equal(resolveDonationPrefillAmount('-1'), 25);
	assert.equal(resolveDonationPrefillAmount(-25), 25);
	assert.equal(resolveDonationPrefillAmount('abc'), 25);
	assert.equal(resolveDonationPrefillAmount('NaN'), 25);
	assert.equal(resolveDonationPrefillAmount('Infinity'), 25);
	assert.equal(resolveDonationPrefillAmount(Number.NaN), 25);
	assert.equal(resolveDonationPrefillAmount(Number.POSITIVE_INFINITY), 25);
});

test('resolveDonationPrefillAmount rounds and clamps positive amounts between 1 and 25000', () => {
	assert.equal(resolveDonationPrefillAmount('1'), 1);
	assert.equal(resolveDonationPrefillAmount(1), 1);
	assert.equal(resolveDonationPrefillAmount('50'), 50);
	assert.equal(resolveDonationPrefillAmount(' 75 '), 75);
	assert.equal(resolveDonationPrefillAmount('0.25'), 1);
	assert.equal(resolveDonationPrefillAmount('12.4'), 12);
	assert.equal(resolveDonationPrefillAmount('12.6'), 13);
	assert.equal(resolveDonationPrefillAmount('25000'), 25000);
	assert.equal(resolveDonationPrefillAmount('30000'), 25000);
	assert.equal(resolveDonationPrefillAmount(100000), 25000);
});

test('resolveDonationGroupSlug ignores campaign and empty tracking parameters', () => {
	assert.equal(resolveDonationGroupSlug(null), '');
	assert.equal(resolveDonationGroupSlug(undefined), '');
	assert.equal(resolveDonationGroupSlug(new URLSearchParams('')), '');
	assert.equal(resolveDonationGroupSlug(new URLSearchParams('fbclid=')), '');
	assert.equal(resolveDonationGroupSlug(new URLSearchParams('fbclid=IwAR12345')), '');
	assert.equal(
		resolveDonationGroupSlug(
			new URLSearchParams('utm_source=newsletter&utm_medium=&utm_campaign=spring&gclid=')
		),
		''
	);
	assert.equal(resolveDonationGroupSlug(new URLSearchParams('=3-feet-please')), '');
	assert.equal(resolveDonationGroupSlug(new URLSearchParams('3-feet-please')), '');
});

test('resolveDonationGroupSlug reads only group, groupSlug, and g in precedence order', () => {
	assert.equal(
		resolveDonationGroupSlug(new URLSearchParams('group=  3-Feet-Please  &fbclid=')),
		'3-feet-please'
	);
	assert.equal(
		resolveDonationGroupSlug(new URLSearchParams('groupSlug=Desert-Wheelmen&utm_source=ig')),
		'desert-wheelmen'
	);
	assert.equal(resolveDonationGroupSlug(new URLSearchParams('g=Tempe-Riders')), 'tempe-riders');
	assert.equal(
		resolveDonationGroupSlug(
			new URLSearchParams('group=first-group&groupSlug=second-group&g=third-group')
		),
		'first-group'
	);
	assert.equal(
		resolveDonationGroupSlug(new URLSearchParams('group=   &groupSlug=Fallback-Group&g=third')),
		'fallback-group'
	);
	assert.equal(
		resolveDonationGroupSlug(new URLSearchParams('group=&groupSlug=&g=Final-Fallback')),
		'final-fallback'
	);
});

test('resolveDonationPrefill normalizes amount, donorName, and donorEmail across campaign links', () => {
	assert.deepEqual(resolveDonationPrefill(null), {
		amount: 25,
		donorName: '',
		donorEmail: ''
	});
	assert.deepEqual(resolveDonationPrefill(new URLSearchParams('fbclid=&utm_source=email')), {
		amount: 25,
		donorName: '',
		donorEmail: ''
	});
	assert.deepEqual(
		resolveDonationPrefill(
			new URLSearchParams('amount=50&name=  Alex+Rider  &email=  alex%40example.com  &fbclid=')
		),
		{
			amount: 50,
			donorName: 'Alex Rider',
			donorEmail: 'alex@example.com'
		}
	);
	const longName = 'N'.repeat(150);
	const longEmail = `${'e'.repeat(260)}@example.com`;
	const truncated = resolveDonationPrefill(
		new URLSearchParams({
			amount: '99.6',
			name: `  ${longName}  `,
			email: `  ${longEmail}  `
		})
	);
	assert.equal(truncated.amount, 100);
	assert.equal(truncated.donorName.length, 120);
	assert.equal(truncated.donorEmail.length, 254);
});

test('both /donate and /groups/[slug]/donate server loads share prefill and publishable key setup', () => {
	assert.match(donatePageServerSource, /resolveDonationGroupSlug\(url\.searchParams\)/);
	assert.doesNotMatch(donatePageServerSource, /RESERVED_DONATE_QUERY_KEYS/);
	assert.match(donatePageServerSource, /#lib\/server\/donationRoutes\.js/);
	assert.match(donatePageServerSource, /loadDonationPageData\(/);
	assert.match(groupDonatePageServerSource, /#lib\/server\/donationRoutes\.js/);
	assert.match(groupDonatePageServerSource, /loadDonationPageData\(/);
	assert.match(donationRoutesServerSource, /resolveDonationPrefill\(url\.searchParams\)/);
	assert.match(donationRoutesServerSource, /resolveStripePublishableKey\(\)/);
});

test('donate page mounts Stripe Elements in Deferred Intent mode and awaits amount sync before submit and intent creation', () => {
	assert.match(donatePageSvelteSource, /mode:\s*'payment'/);
	assert.match(donatePageSvelteSource, /currency:\s*'usd'/);
	assert.match(donatePageSvelteSource, /elements\.update\(\{\s*amount:\s*nextAmountCents\s*\}\)/);
	assert.doesNotMatch(
		donatePageSvelteSource,
		/elements\.update\([^)]*\)\s*\)\s*\.catch\(\(\)\s*=>\s*\{\}\)/
	);
	assert.match(donatePageSvelteSource, /await elementsAmountSync\.ensureSynced\(amountCents\)/);
	assert.match(donatePageSvelteSource, /await elements\.submit\(\)/);
	assert.match(donatePageSvelteSource, /clientSecret:\s*paymentIntentClientSecret/);
	assert.match(donatePageSvelteSource, /\/api\/donations\/update-payment-intent/);

	const syncIndex = donatePageSvelteSource.indexOf(
		'await elementsAmountSync.ensureSynced(amountCents)'
	);
	const submitIndex = donatePageSvelteSource.indexOf('await elements.submit()');
	const createIndex = donatePageSvelteSource.indexOf(
		'await createPaymentIntentForSubmission(checkoutAmount)'
	);
	const confirmIndex = donatePageSvelteSource.indexOf('await stripe.confirmPayment(');
	assert.ok(
		syncIndex > -1 &&
			submitIndex > syncIndex &&
			createIndex > submitIndex &&
			confirmIndex > createIndex
	);
});

test('createElementsAmountSync awaits a delayed in-flight amount update before checkout proceeds and records applied amount only after resolution', async () => {
	/** @type {number[]} */
	const updateCalls = [];
	/** @type {string[]} */
	const events = [];
	const delayedUpdate = createDeferred();

	const sync = createElementsAmountSync({
		initialAmountCents: 5000,
		updateAmount(nextAmountCents) {
			updateCalls.push(nextAmountCents);
			events.push(`update:start:${nextAmountCents}`);
			return delayedUpdate.promise.then(() => {
				events.push(`update:resolved:${nextAmountCents}`);
			});
		}
	});

	// Reactive effect triggers an amount update from $50 to $100 that stays pending.
	sync.updateInBackground(10000);
	assert.equal(sync.isPending(), true);
	assert.equal(
		sync.getAppliedAmountCents(),
		5000,
		'Applied amount must remain 5000 until elements.update resolves'
	);
	assert.deepEqual(updateCalls, [10000]);

	// Checkout starts while the $100 update is still in flight.
	let submitRan = false;
	const checkoutPromise = (async () => {
		const syncedAmount = await sync.ensureSynced(10000);
		events.push(`elements.submit:${syncedAmount}`);
		submitRan = true;
	})();

	await Promise.resolve();
	await Promise.resolve();
	assert.equal(submitRan, false, 'elements.submit must not run before delayed update resolves');
	assert.equal(sync.getAppliedAmountCents(), 5000);
	assert.deepEqual(updateCalls, [10000], 'Checkout must await existing in-flight update');

	delayedUpdate.resolve();
	await checkoutPromise;

	assert.equal(submitRan, true);
	assert.equal(sync.isPending(), false);
	assert.equal(sync.getAppliedAmountCents(), 10000);
	assert.deepEqual(events, [
		'update:start:10000',
		'update:resolved:10000',
		'elements.submit:10000'
	]);
});

test('createElementsAmountSync surfaces rejected background updates, keeps previous applied amount, and retries on checkout', async () => {
	/** @type {number[]} */
	const updateCalls = [];
	/** @type {string[]} */
	const backgroundErrors = [];
	/** @type {number[]} */
	const backgroundSuccesses = [];
	let attempt = 0;

	const sync = createElementsAmountSync({
		initialAmountCents: 5000,
		updateAmount(nextAmountCents) {
			attempt += 1;
			updateCalls.push(nextAmountCents);
			if (attempt === 1) {
				return Promise.reject(new Error('Background update failed.'));
			}
			if (attempt === 2) {
				return Promise.reject(new Error('Checkout retry failed.'));
			}
			return Promise.resolve();
		},
		onBackgroundError(err) {
			backgroundErrors.push(err.message);
		},
		onBackgroundSuccess(applied) {
			backgroundSuccesses.push(applied);
		}
	});

	// 1. Background effect fails to update from $50 to $100.
	sync.updateInBackground(10000);
	await new Promise((resolve) => setImmediate(resolve));

	assert.deepEqual(backgroundErrors, ['Background update failed.']);
	assert.equal(sync.isPending(), false);
	assert.equal(sync.getAppliedAmountCents(), 5000, 'Failed update must not mark 10000 as applied');

	// 2. First checkout retry also fails: aborts before elements.submit and preserves 5000.
	await assert.rejects(() => sync.ensureSynced(10000), /Checkout retry failed\./);
	assert.equal(sync.getAppliedAmountCents(), 5000);
	assert.deepEqual(updateCalls, [10000, 10000]);

	// 3. Second checkout retry succeeds and records 10000.
	const synced = await sync.ensureSynced(10000);
	assert.equal(synced, 10000);
	assert.equal(sync.getAppliedAmountCents(), 10000);
	assert.deepEqual(updateCalls, [10000, 10000, 10000]);
	assert.deepEqual(backgroundSuccesses, []);
});

test('createElementsAmountSync aborts checkout if an awaited in-flight update rejects, then succeeds on retry', async () => {
	/** @type {number[]} */
	const updateCalls = [];
	/** @type {string[]} */
	const backgroundErrors = [];
	const inFlight = createDeferred();
	let firstCall = true;

	const sync = createElementsAmountSync({
		initialAmountCents: 2500,
		updateAmount(nextAmountCents) {
			updateCalls.push(nextAmountCents);
			if (firstCall) {
				firstCall = false;
				return inFlight.promise;
			}
			return Promise.resolve();
		},
		onBackgroundError(err) {
			backgroundErrors.push(err.message);
		}
	});

	sync.updateInBackground(7500);
	const checkoutAttempt = sync.ensureSynced(7500);

	inFlight.reject(new Error('Stripe Elements iframe disconnected.'));

	await assert.rejects(checkoutAttempt, /Stripe Elements iframe disconnected\./);
	assert.equal(sync.getAppliedAmountCents(), 2500);
	assert.deepEqual(backgroundErrors, ['Stripe Elements iframe disconnected.']);
	assert.deepEqual(updateCalls, [7500]);

	const retried = await sync.ensureSynced(7500);
	assert.equal(retried, 7500);
	assert.equal(sync.getAppliedAmountCents(), 7500);
	assert.deepEqual(updateCalls, [7500, 7500]);
});

test('createElementsAmountSync serializes overlapping updates including reverting to initial amount and normalizes blank errors', async () => {
	/** @type {number[]} */
	const updateCalls = [];
	/** @type {Array<ReturnType<typeof createDeferred>>} */
	const deferreds = [];
	/** @type {number[]} */
	const successes = [];

	const sync = createElementsAmountSync({
		initialAmountCents: 5000,
		updateAmount(nextAmountCents) {
			updateCalls.push(nextAmountCents);
			const d = createDeferred();
			deferreds.push(d);
			return d.promise;
		},
		onBackgroundSuccess(applied) {
			successes.push(applied);
		}
	});

	// User clicks $100 then immediately clicks back to $50 while $100 is still in flight.
	sync.updateInBackground(10000);
	sync.updateInBackground(5000);
	assert.deepEqual(updateCalls, [10000]);

	deferreds[0].resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(
		updateCalls,
		[10000, 5000],
		'Reverting to 5000 while 10000 was in flight must still apply 5000 afterwards'
	);

	deferreds[1].resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(sync.getAppliedAmountCents(), 5000);
	assert.deepEqual(successes, [5000]);

	assert.equal(
		normalizeElementsAmountUpdateError(null).message,
		'Unable to update donation amount. Please try again.'
	);
	assert.equal(normalizeElementsAmountUpdateError('Custom failure').message, 'Custom failure');
});

test('createDonationPaymentIntent and updateDonationPaymentIntent reject missing or invalid donorEmail', () => {
	const createStart = donationsServerSource.indexOf(
		'export async function createDonationPaymentIntent'
	);
	const updateStart = donationsServerSource.indexOf(
		'export async function updateDonationPaymentIntent'
	);
	const resolveGroupOwnerStart = donationsServerSource.indexOf(
		'async function resolveGroupOwnerEmails'
	);
	assert.ok(createStart > -1 && updateStart > createStart && resolveGroupOwnerStart > updateStart);

	const createBody = donationsServerSource.slice(createStart, updateStart);
	const updateBody = donationsServerSource.slice(updateStart, resolveGroupOwnerStart);
	const emailErrorSnippet =
		"error: 'A valid donor email is required so we can send your confirmation.'";

	assert.ok(createBody.includes('if (!normalizedDonorEmail)'));
	assert.ok(createBody.includes(emailErrorSnippet));
	assert.ok(updateBody.includes('if (!normalizedDonorEmail)'));
	assert.ok(updateBody.includes(emailErrorSnippet));
});
