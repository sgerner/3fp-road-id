import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
	DEFAULT_DONATION_AMOUNT,
	resolveDonationGroupSlug,
	resolveDonationPrefill,
	resolveDonationPrefillAmount
} from '../donations/constants.js';

const donatePageServerSource = fs.readFileSync(
	new URL('../../routes/donate/+page.server.js', import.meta.url),
	'utf8'
);
const groupDonatePageServerSource = fs.readFileSync(
	new URL('../../routes/groups/[slug]/donate/+page.server.js', import.meta.url),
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
	assert.match(donatePageServerSource, /resolveDonationPrefill\(url\.searchParams\)/);
	assert.doesNotMatch(donatePageServerSource, /RESERVED_DONATE_QUERY_KEYS/);
	assert.match(groupDonatePageServerSource, /resolveDonationPrefill\(url\.searchParams\)/);
	assert.match(donatePageServerSource, /resolveStripePublishableKey\(\)/);
	assert.match(groupDonatePageServerSource, /resolveStripePublishableKey\(\)/);
});

test('donate page mounts Stripe Elements in Deferred Intent mode and validates/submits before intent creation', () => {
	assert.match(donatePageSvelteSource, /mode:\s*'payment'/);
	assert.match(donatePageSvelteSource, /currency:\s*'usd'/);
	assert.match(donatePageSvelteSource, /elements\.update\(\{\s*amount:\s*nextAmountCents\s*\}\)/);
	assert.match(donatePageSvelteSource, /await elements\.submit\(\)/);
	assert.match(donatePageSvelteSource, /clientSecret:\s*paymentIntentClientSecret/);
	assert.match(donatePageSvelteSource, /\/api\/donations\/update-payment-intent/);

	const submitIndex = donatePageSvelteSource.indexOf('await elements.submit()');
	const createIndex = donatePageSvelteSource.indexOf('await createPaymentIntentForSubmission()');
	const confirmIndex = donatePageSvelteSource.indexOf('await stripe.confirmPayment(');
	assert.ok(submitIndex > -1 && createIndex > submitIndex && confirmIndex > createIndex);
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
