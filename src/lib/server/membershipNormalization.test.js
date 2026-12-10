import assert from 'node:assert/strict';
import test from 'node:test';
import {
	ACTIVE_MEMBERSHIP_STATUSES,
	ACTIVE_MEMBERSHIP_STATUS_SET,
	ALLOWED_FORM_FIELD_TYPES,
	PROGRAM_CONTRIBUTION_MODES,
	cleanNullableText,
	cleanText,
	extractStripeObjectId,
	normalizeBoolean,
	normalizeContributionMode,
	normalizeCurrency,
	normalizeInteger,
	normalizeNullableAmountCents,
	sanitizeEmail
} from './membershipNormalization.js';

test('domain constants expose expected membership values', () => {
	assert.deepEqual([...PROGRAM_CONTRIBUTION_MODES], ['paid', 'donation']);
	assert.deepEqual(
		[...ALLOWED_FORM_FIELD_TYPES],
		['text', 'textarea', 'email', 'phone', 'number', 'select', 'multiselect', 'checkbox', 'date']
	);
	assert.deepEqual(ACTIVE_MEMBERSHIP_STATUSES, ['active', 'past_due', 'paused']);
	assert.deepEqual([...ACTIVE_MEMBERSHIP_STATUS_SET], ['active', 'past_due', 'paused']);
});

test('cleanText and cleanNullableText trim, coerce, and enforce maxLength', () => {
	assert.equal(cleanText(null), '');
	assert.equal(cleanText(undefined), '');
	assert.equal(cleanText('  hello world  '), 'hello world');
	assert.equal(cleanText('  hello world  ', 5), 'hello');
	assert.equal(cleanText(42, 1), '4');

	assert.equal(cleanNullableText(null), null);
	assert.equal(cleanNullableText(undefined), null);
	assert.equal(cleanNullableText('   '), null);
	assert.equal(cleanNullableText('  abc  '), 'abc');
	assert.equal(cleanNullableText('  abcdef  ', 3), 'abc');
});

test('sanitizeEmail lowercases valid emails and rejects invalid inputs', () => {
	assert.equal(sanitizeEmail('  Rider@Example.COM  '), 'rider@example.com');
	assert.equal(sanitizeEmail(''), '');
	assert.equal(sanitizeEmail('   '), '');
	assert.equal(sanitizeEmail(null), '');
	assert.equal(sanitizeEmail('not-an-email'), '');
	assert.equal(sanitizeEmail('has space@example.com'), '');
	assert.equal(sanitizeEmail('missing-tld@example'), '');
});

test('normalizeBoolean handles booleans, strings, numbers, and fallback', () => {
	assert.equal(normalizeBoolean(true), true);
	assert.equal(normalizeBoolean(false), false);
	assert.equal(normalizeBoolean('true'), true);
	assert.equal(normalizeBoolean('1'), true);
	assert.equal(normalizeBoolean(1), true);
	assert.equal(normalizeBoolean('false'), false);
	assert.equal(normalizeBoolean('0'), false);
	assert.equal(normalizeBoolean(0), false);
	assert.equal(normalizeBoolean('yes'), false);
	assert.equal(normalizeBoolean('yes', true), true);
	assert.equal(normalizeBoolean(undefined, true), true);
});

test('normalizeInteger parses integers and preserves fallback', () => {
	assert.equal(normalizeInteger('42'), 42);
	assert.equal(normalizeInteger('-7'), -7);
	assert.equal(normalizeInteger(15), 15);
	assert.equal(normalizeInteger(''), null);
	assert.equal(normalizeInteger(null), null);
	assert.equal(normalizeInteger(undefined), null);
	assert.equal(normalizeInteger('abc', 9), 9);
	assert.equal(normalizeInteger('', 0), 0);
});

test('normalizeNullableAmountCents accepts non-negative integers and rejects negatives or blanks', () => {
	assert.equal(normalizeNullableAmountCents(0), 0);
	assert.equal(normalizeNullableAmountCents('2500'), 2500);
	assert.equal(normalizeNullableAmountCents(-1), null);
	assert.equal(normalizeNullableAmountCents('-50'), null);
	assert.equal(normalizeNullableAmountCents(''), null);
	assert.equal(normalizeNullableAmountCents(null), null);
	assert.equal(normalizeNullableAmountCents(undefined), null);
	assert.equal(normalizeNullableAmountCents('abc'), null);
});

test('normalizeCurrency lowercases, trims, caps length, and defaults to usd', () => {
	assert.equal(normalizeCurrency('USD'), 'usd');
	assert.equal(normalizeCurrency('  EUR  '), 'eur');
	assert.equal(normalizeCurrency(''), 'usd');
	assert.equal(normalizeCurrency('   '), 'usd');
	assert.equal(normalizeCurrency(null), 'usd');
	assert.equal(normalizeCurrency('abcdefghijkl'), 'abcdefghij');
});

test('normalizeContributionMode maps legacy aliases and falls back safely', () => {
	assert.equal(normalizeContributionMode('paid'), 'paid');
	assert.equal(normalizeContributionMode('DONATION'), 'donation');
	assert.equal(normalizeContributionMode('none'), 'donation');
	assert.equal(normalizeContributionMode('required_fee'), 'paid');
	assert.equal(normalizeContributionMode('unknown'), 'donation');
	assert.equal(normalizeContributionMode('unknown', 'paid'), 'paid');
	assert.equal(normalizeContributionMode(null, 'paid'), 'paid');
});

test('extractStripeObjectId handles strings, objects, whitespace, length caps, and empty values', () => {
	assert.equal(extractStripeObjectId('sub_123'), 'sub_123');
	assert.equal(extractStripeObjectId('  sub_123  '), 'sub_123');
	assert.equal(extractStripeObjectId({ id: 'pi_456' }), 'pi_456');
	assert.equal(extractStripeObjectId({ id: '  ch_789  ' }), 'ch_789');

	assert.equal(extractStripeObjectId(null), null);
	assert.equal(extractStripeObjectId(undefined), null);
	assert.equal(extractStripeObjectId(''), null);
	assert.equal(extractStripeObjectId('   '), null);
	assert.equal(extractStripeObjectId({}), null);
	assert.equal(extractStripeObjectId({ id: '   ' }), null);
	assert.equal(extractStripeObjectId(12345), null);
	assert.equal(extractStripeObjectId(true), null);

	const longId = `sub_${'a'.repeat(300)}`;
	assert.equal(extractStripeObjectId(longId)?.length, 255);
	assert.equal(extractStripeObjectId({ id: longId })?.length, 255);
});
