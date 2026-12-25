import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { compile } from 'svelte/compiler';

const PAGE_PATH = path.resolve(import.meta.dirname, '+page.svelte');
const pageSource = fs.readFileSync(PAGE_PATH, 'utf8');

/**
 * Extracts the pending-payment branch (`{:else if !data?.paid}` ... `{:else}`)
 * and the Check payment status `<button>` class tokens from `+page.svelte`.
 *
 * @param {string} source
 * @returns {{ branch: string, buttonMarkup: string, classList: Set<string> }}
 */
function extractPendingPaymentButton(source) {
	const branchMatch = source.match(/\{:else if !data\?\.paid\}([\s\S]*?)\{:else\}/);
	assert.ok(branchMatch, 'Expected pending-payment {:else if !data?.paid} branch in +page.svelte');
	const branch = branchMatch[1];

	const buttonMatch = branch.match(/<button\b[\s\S]*?<\/button>/);
	assert.ok(buttonMatch, 'Expected a <button> inside the pending-payment branch');
	const buttonMarkup = buttonMatch[0];

	const classMatch = buttonMarkup.match(/\bclass="([^"]+)"/);
	assert.ok(classMatch, 'Expected a class attribute on the pending-payment button');

	return {
		branch,
		buttonMarkup,
		classList: new Set(classMatch[1].trim().split(/\s+/))
	};
}

test('donate success page compiles cleanly for client and server targets', () => {
	const clientCompiled = compile(pageSource, { filename: '+page.svelte', generate: 'client' });
	const serverCompiled = compile(pageSource, { filename: '+page.svelte', generate: 'server' });
	assert.ok(clientCompiled.js.code.length > 0, '+page.svelte should compile for client');
	assert.ok(serverCompiled.js.code.length > 0, '+page.svelte should compile for server');
});

test('pending-payment Check payment status button uses high-contrast resting and hover tokens', () => {
	const { branch, buttonMarkup, classList } = extractPendingPaymentButton(pageSource);

	assert.match(branch, /\bbg-secondary-500\b/, 'Pending-payment section uses bg-secondary-500');

	assert.ok(
		classList.has('bg-surface-950'),
		'Expected dark resting button background (bg-surface-950)'
	);
	assert.ok(
		classList.has('text-primary-500'),
		'Expected high-contrast resting text token (text-primary-500) on bg-surface-950'
	);
	assert.ok(
		!classList.has('text-secondary-500'),
		'Pending-payment button must not pair low-contrast text-secondary-500 with bg-surface-950'
	);

	assert.ok(
		classList.has('hover:bg-surface-50'),
		'Expected light hover background (hover:bg-surface-50) distinct from bg-secondary-500 section'
	);
	assert.ok(
		classList.has('hover:text-surface-950'),
		'Expected dark hover text (hover:text-surface-950) to stay readable on hover:bg-surface-50'
	);
	assert.ok(
		!classList.has('hover:bg-secondary-500'),
		'Pending-payment button must not blend into the bg-secondary-500 parent section on hover'
	);

	assert.match(buttonMarkup, /\bdisabled=\{refreshing\}/);
	assert.match(buttonMarkup, /\bonclick=\{checkPaymentStatus\}/);
});
