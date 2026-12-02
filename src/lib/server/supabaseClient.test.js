import assert from 'node:assert/strict';
import test from 'node:test';

import { createInternalSupabaseFetch, rewriteSupabaseRequestUrl } from './supabaseInternalUrl.js';

test('rewriteSupabaseRequestUrl rewrites matching public origin to internal origin', () => {
	const rewritten = rewriteSupabaseRequestUrl(
		'https://supabase.3fp.org/rest/v1/rides?select=id&limit=5',
		'https://supabase.3fp.org',
		'http://3fp-supabase-kong:8000'
	);
	assert.equal(rewritten, 'http://3fp-supabase-kong:8000/rest/v1/rides?select=id&limit=5');
});

test('rewriteSupabaseRequestUrl leaves unrelated origins untouched', () => {
	const original = 'https://api.stripe.com/v1/charges';
	assert.equal(
		rewriteSupabaseRequestUrl(
			original,
			'https://supabase.3fp.org',
			'http://3fp-supabase-kong:8000'
		),
		original
	);
});

test('createInternalSupabaseFetch returns undefined when internal URL is unset or identical', () => {
	assert.equal(
		createInternalSupabaseFetch({
			publicUrl: 'https://supabase.3fp.org',
			internalUrl: ''
		}),
		undefined
	);
	assert.equal(
		createInternalSupabaseFetch({
			publicUrl: 'https://supabase.3fp.org',
			internalUrl: 'https://supabase.3fp.org'
		}),
		undefined
	);
});

test('createInternalSupabaseFetch rewrites string, URL, and Request inputs', async () => {
	const seen = [];
	const fakeFetch = async (input) => {
		seen.push(typeof input === 'string' ? input : input.url);
		return new Response('ok', { status: 200 });
	};

	const customFetch = createInternalSupabaseFetch({
		publicUrl: 'https://supabase.3fp.org',
		internalUrl: 'http://3fp-supabase-kong:8000',
		baseFetch: fakeFetch
	});

	assert.ok(customFetch);
	await customFetch('https://supabase.3fp.org/auth/v1/user');
	await customFetch(new URL('https://supabase.3fp.org/storage/v1/bucket'));
	await customFetch(new Request('https://supabase.3fp.org/rest/v1/groups?limit=1'));

	assert.deepEqual(seen, [
		'http://3fp-supabase-kong:8000/auth/v1/user',
		'http://3fp-supabase-kong:8000/storage/v1/bucket',
		'http://3fp-supabase-kong:8000/rest/v1/groups?limit=1'
	]);
});
