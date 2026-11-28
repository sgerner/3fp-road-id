import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compile, parse } from 'svelte/compiler';

const donatePageUrl = new URL('../../routes/donate/+page.svelte', import.meta.url);
const donateSource = fs.readFileSync(donatePageUrl, 'utf8');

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
