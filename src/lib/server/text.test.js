import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanText, normalizePaymentEmail, safeTrim } from './text.js';
import { escapeHtml } from '../markdown.js';

test('safeTrim ignores array indexes and retains non-nullish values', () => {
	assert.deepEqual([null, undefined, false, 0, '  hello  '].map(safeTrim), [
		'',
		'',
		'false',
		'0',
		'hello'
	]);
});

test('cleanText trims before applying optional slice limits', () => {
	assert.equal(cleanText('  abc  ', 0), 'abc');
	assert.equal(cleanText('  abc  ', 2), 'ab');
	assert.equal(cleanText('  abc  ', -1), 'ab');
	assert.equal(cleanText(null, 2), '');
});

test('payment email normalization accepts strings only', () => {
	assert.equal(normalizePaymentEmail(' Test@Example.ORG '), 'test@example.org');
	for (const value of [null, ['test@example.org'], 'missing-domain@', 'a b@example.org']) {
		assert.equal(normalizePaymentEmail(value), '');
	}
});

test('HTML encoding preserves surrounding spaces unless the caller trims first', () => {
	const value = '  <"&amp;\'>  ';
	const encoded = '&lt;&quot;&amp;amp;&#39;&gt;';
	assert.equal(escapeHtml(value), `  ${encoded}  `);
	assert.equal(escapeHtml(safeTrim(value)), encoded);
	assert.equal(escapeHtml(0), '0');
});
