import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return readFileSync(resolve(ROOT_DIR, relativePath), 'utf8');
}

test('src/3fp.css defines semantic WCAG 1.4.11 control border tokens for data-theme="3fp"', () => {
	const css = readRepoFile('src/3fp.css');

	assert.match(css, /--control-border-asphalt:\s*var\(--color-surface-500\);/);
	assert.match(css, /--control-border-panel:\s*var\(--color-surface-400\);/);
	assert.match(
		css,
		/--control-border-adaptive:\s*light-dark\(\s*var\(--color-surface-600\),\s*var\(--color-surface-400\)\s*\);/
	);
	assert.match(
		css,
		/--control-border-focus:\s*light-dark\(\s*var\(--color-surface-950\),\s*var\(--color-primary-500\)\s*\);/
	);
});

test('src/app.css wires global 2px solid borders and layered adaptive/focus border tokens for form primitives', () => {
	const css = readRepoFile('src/app.css');

	assert.match(css, /@layer components\s*\{/);
	assert.match(css, /border-color:\s*var\(\s*--control-border-adaptive\b/s);
	assert.match(css, /border-color:\s*var\(\s*--control-border-focus\b/s);
	assert.match(
		css,
		/\.select:not\(\.border-0,\s*\.border-none\),\s*\.textarea:not\(\.border-0,\s*\.border-none\)\s*\)\s*\{\s*border-style:\s*solid;\s*border-width:\s*2px;\s*--tw-ring-shadow:\s*0 0 #0000;/s
	);
	assert.match(
		css,
		/:where\(\.checkbox,\s*\.radio\):not\(:disabled\)\s*\{\s*border-style:\s*solid;\s*border-width:\s*2px;/s
	);
});

test('microsite layout scopes CSS color-scheme to data-color-mode so light-dark() tokens resolve accurately', () => {
	const layout = readRepoFile('src/routes/[siteSlug]/+layout.svelte');

	assert.match(
		layout,
		/\.microsite-shell\[data-color-mode='light'\]\s*\{[^}]*color-scheme:\s*light;/s
	);
	assert.match(
		layout,
		/\.microsite-shell\[data-color-mode='dark'\]\s*\{[^}]*color-scheme:\s*dark;/s
	);
	assert.match(
		layout,
		/\.microsite-shell\.site-tbag,\s*\.microsite-shell\.site-tbag\.microsite-bg--cinematic\s*\{[^}]*color-scheme:\s*light;/s
	);
	assert.match(
		layout,
		/\.microsite-shell\.site-tbag\[data-color-mode='dark'\]\s*\{[^}]*color-scheme:\s*dark;/s
	);
	assert.match(layout, /\.microsite-shell\.site-advocacy,[^{]*\{[^}]*color-scheme:\s*light;/s);
	assert.match(
		layout,
		/\.microsite-shell\.site-advocacy\[data-color-mode='dark'\]\s*\{[^}]*color-scheme:\s*dark;/s
	);
});

test('asphalt commerce and intake routes migrate active controls off low-contrast surface-700/800/950 borders while keeping disabled #country muted', () => {
	const donate = readRepoFile('src/routes/donate/+page.svelte');
	const getInvolved = readRepoFile('src/routes/get-involved/+page.svelte');
	const merch = readRepoFile('src/routes/merch/+page.svelte');
	const checkout = readRepoFile('src/routes/merch/checkout/+page.svelte');
	const orders = readRepoFile('src/routes/merch/orders/+page.svelte');

	for (const id of ['donor_name', 'donor_email', 'donor_message']) {
		const snippet = donate.slice(
			Math.max(0, donate.indexOf(`id="${id}"`) - 120),
			donate.indexOf(`id="${id}"`) + 320
		);
		assert.match(snippet, /border-surface-500/, `donate #${id} must use border-surface-500`);
		assert.match(snippet, /bg-surface-950/, `donate #${id} must use bg-surface-950`);
		assert.doesNotMatch(snippet, /border-surface-(?:700|800|950)/);
	}

	for (const id of ['fullName', 'email', 'phone', 'message']) {
		const snippet = getInvolved.slice(
			Math.max(0, getInvolved.indexOf(`id="${id}"`) - 120),
			getInvolved.indexOf(`id="${id}"`) + 320
		);
		assert.match(snippet, /border-surface-500/, `get-involved #${id} must use border-surface-500`);
		assert.match(snippet, /bg-surface-950/, `get-involved #${id} must use bg-surface-950`);
		assert.doesNotMatch(snippet, /border-surface-(?:700|800|950)/);
	}

	assert.match(
		merch,
		/isSelected\s*\?\s*'border-primary-500 bg-primary-500 text-surface-950'\s*:\s*'border-surface-500 bg-surface-950 text-surface-50/s
	);
	assert.match(merch, /border-surface-400 bg-surface-950 inline-flex items-center border-2/);

	for (const id of [
		'customer_name',
		'customer_email',
		'customer_phone',
		'manual_method',
		'line1',
		'line2',
		'city',
		'state',
		'postal'
	]) {
		const idx = checkout.indexOf(`id="${id}"`);
		assert.ok(idx >= 0, `checkout must contain #${id}`);
		const snippet = checkout.slice(Math.max(0, idx - 120), idx + 650);
		assert.match(snippet, /border-surface-500/, `checkout #${id} must use border-surface-500`);
		assert.match(snippet, /bg-surface-950/, `checkout #${id} must use bg-surface-950`);
		assert.doesNotMatch(snippet, /border-surface-(?:700|800|950)/);
	}

	const triggerIdx = checkout.indexOf('aria-label="Toggle state options"');
	assert.ok(triggerIdx >= 0);
	const triggerSnippet = checkout.slice(Math.max(0, triggerIdx - 450), triggerIdx + 120);
	assert.match(triggerSnippet, /border-surface-500/);
	assert.match(triggerSnippet, /bg-surface-950/);
	assert.match(triggerSnippet, /focus:border-primary-500/);
	assert.match(triggerSnippet, /focus-visible:border-primary-500/);

	const countryIdx = checkout.indexOf('id="country"');
	assert.ok(countryIdx >= 0);
	const countrySnippet = checkout.slice(Math.max(0, countryIdx - 80), countryIdx + 320);
	assert.match(countrySnippet, /\bdisabled\b/);
	assert.match(countrySnippet, /border-surface-800/);

	const notesIdx = checkout.indexOf('id="notes"');
	assert.ok(notesIdx >= 0);
	const notesSnippet = checkout.slice(Math.max(0, notesIdx - 80), notesIdx + 380);
	assert.match(notesSnippet, /border-surface-600/);
	assert.match(notesSnippet, /dark:border-surface-400/);

	for (const id of ['lookup_order_number', 'lookup_email']) {
		const idx = orders.indexOf(`id="${id}"`);
		assert.ok(idx >= 0);
		const snippet = orders.slice(Math.max(0, idx - 120), idx + 320);
		assert.match(snippet, /border-surface-500/);
		assert.match(snippet, /bg-surface-950/);
		assert.doesNotMatch(snippet, /border-surface-(?:700|800|950)/);
	}
});

test('ride widget configurator, iframe widget, and microsites define dedicated >= 3:1 control border tokens', () => {
	const widgetHost = readRepoFile('src/routes/ride/widget/+page.svelte');
	const widgetFrame = readRepoFile('src/routes/ride/widget/frame/+page.svelte');
	const micrositePage = readRepoFile('src/routes/[siteSlug]/+page.svelte');
	const joinPage = readRepoFile('src/routes/[siteSlug]/join/+page.svelte');

	assert.match(widgetHost, /\.toggle-switch\s*\{[^}]*border:\s*2px solid/s);
	assert.match(widgetFrame, /--widget-control-line:\s*#64748b;/);
	assert.match(widgetFrame, /--widget-control-line:\s*#647fa3;/);
	assert.match(widgetFrame, /--widget-line:\s*#dde3ef;/);

	assert.match(micrositePage, /--advocacy-control-line:\s*#55707e;/);
	assert.match(micrositePage, /--advocacy-control-line:\s*#6f95a3;/);

	assert.match(
		joinPage,
		/--join-line-strong:\s*color-mix\(in oklab,\s*var\(--color-surface-950,\s*#0f172a\)\s*56%,\s*transparent\);/
	);
	assert.match(joinPage, /--join-line-strong:\s*rgb\(21 94 117 \/ 0\.72\);/);
	assert.match(joinPage, /--join-line-strong:\s*rgb\(139 201 207 \/ 0\.68\);/);

	const manageMembership = readRepoFile('src/routes/groups/[slug]/manage/membership/+page.svelte');
	assert.match(
		manageMembership,
		/@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*?\.unified-save-bar\s+:global\(\.btn\)\s*\{\s*padding-block:\s*calc\(0\.75rem - 2px\);\s*padding-inline:\s*calc\(1rem - 2px\);/
	);
});

test('RideEditor hero sets light foreground color and gallery trigger uses preset-tonal-surface', () => {
	const rideEditor = readRepoFile('src/lib/components/ride/RideEditor.svelte');

	assert.match(
		rideEditor,
		/\.editor-hero\s*\{[^}]*background:\s*var\(--color-surface-900\);[^}]*color:\s*var\(--color-surface-50\);/s
	);

	const publicRideIdx = rideEditor.indexOf('View public ride');
	assert.ok(publicRideIdx >= 0, 'RideEditor must contain View public ride link');
	const publicRideSnippet = rideEditor.slice(Math.max(0, publicRideIdx - 260), publicRideIdx + 60);
	assert.match(publicRideSnippet, /border-surface-400/);
	assert.match(publicRideSnippet, /text-surface-50/);
	assert.match(publicRideSnippet, /border-2/);

	const galleryIdx = rideEditor.indexOf('Add gallery photos');
	assert.ok(galleryIdx >= 0, 'RideEditor must contain Add gallery photos trigger');
	const gallerySnippet = rideEditor.slice(Math.max(0, galleryIdx - 320), galleryIdx + 60);
	assert.match(gallerySnippet, /preset-tonal-surface/);
	assert.doesNotMatch(gallerySnippet, /preset-outlined-primary-500/);
});
