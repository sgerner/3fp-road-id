import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compile } from 'svelte/compiler';
import {
	createLiveStatusController,
	DEFAULT_REANNOUNCE_GAP_MS,
	DEFAULT_STATUS_DEBOUNCE_MS,
	formatCopyButtonSrSuffix,
	normalizeStatusMessage
} from '#lib/ui/liveStatus.js';
import { formatMerchCartStatus, merchCart } from '#lib/merch/cart.js';

const REPO_ROOT = process.cwd();

function readRepoFile(relPath) {
	return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

function createFakeClock() {
	let now = 0;
	let nextId = 1;
	/** @type {Map<number, { due: number, fn: () => void }>} */
	const timers = new Map();

	return {
		setTimer(fn, delay = 0) {
			const id = nextId++;
			timers.set(id, { due: now + Math.max(0, Number(delay) || 0), fn });
			return /** @type {any} */ (id);
		},
		clearTimer(id) {
			timers.delete(/** @type {any} */ (id));
		},
		advance(ms) {
			const target = now + ms;
			while (true) {
				let earliestId = null;
				let earliestDue = Infinity;
				for (const [id, entry] of timers.entries()) {
					if (entry.due <= target && entry.due < earliestDue) {
						earliestDue = entry.due;
						earliestId = id;
					}
				}
				if (earliestId === null) break;
				const entry = timers.get(earliestId);
				timers.delete(earliestId);
				now = earliestDue;
				entry?.fn();
			}
			now = target;
		},
		get pendingCount() {
			return timers.size;
		}
	};
}

test('normalizeStatusMessage collapses internal whitespace and trims empty input', () => {
	assert.equal(normalizeStatusMessage('  12   groups \n shown  '), '12 groups shown');
	assert.equal(normalizeStatusMessage(''), '');
	assert.equal(normalizeStatusMessage(null), '');
	assert.equal(normalizeStatusMessage(undefined), '');
});

test('formatCopyButtonSrSuffix preserves WCAG 2.2 SC 2.5.3 prefix accessible names across idle, copied, error, and icon-only states', () => {
	// Prefix-matching ariaLabel in idle, copied, and error states (e.g. signature & email DNS studios)
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: 'Copy',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy signature HTML'
		}),
		', signature HTML'
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'copied',
			label: 'Copy',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy signature HTML'
		}),
		', signature HTML'
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'error',
			label: 'Copy',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy signature HTML'
		}),
		', signature HTML'
	);

	// Multi-word "Copy name" -> "Copied" in domain studio
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: 'Copy name',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy name for A record @'
		}),
		', for A record @'
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'copied',
			label: 'Copy name',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy name for A record @'
		}),
		', name for A record @'
	);

	// Non-"Copy" visible labels ("Value", "Claim URL") keep visible label first in idle and "Copied" first after copy
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: 'Value',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy value for A record @'
		}),
		', Copy value for A record @'
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'copied',
			label: 'Value',
			copiedLabel: 'Copied',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy value for A record @'
		}),
		', value for A record @'
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: 'Claim URL',
			copiedLabel: 'Copied!',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy Claim URL for Bike Tempe'
		}),
		', Copy Claim URL for Bike Tempe'
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'copied',
			label: 'Claim URL',
			copiedLabel: 'Copied!',
			errorLabel: 'Copy failed',
			ariaLabel: 'Copy Claim URL for Bike Tempe'
		}),
		', Claim URL for Bike Tempe'
	);

	// Empty / identical / icon-only cases omit redundant sr-only text
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: 'Copy URL',
			copiedLabel: 'Copied!',
			ariaLabel: ''
		}),
		''
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: 'Copy URL',
			copiedLabel: 'Copied!',
			ariaLabel: 'Copy URL'
		}),
		''
	);
	assert.equal(
		formatCopyButtonSrSuffix({
			copyState: 'idle',
			label: '',
			copiedLabel: '',
			ariaLabel: 'Copy link'
		}),
		''
	);
});

test('createLiveStatusController suppresses initial load, debounces rapid updates by 300ms, and re-announces identical messages when announceKey changes', () => {
	const clock = createFakeClock();
	/** @type {string[]} */
	const updates = [];

	const controller = createLiveStatusController({
		onUpdate: (text) => updates.push(text),
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer
	});

	assert.equal(DEFAULT_STATUS_DEBOUNCE_MS, 300);
	assert.equal(DEFAULT_REANNOUNCE_GAP_MS, 50);
	assert.equal(controller.isArmed, false);

	// Updates before arm() and arm() itself must not emit initial-load announcements
	controller.update('24 groups shown.', 0);
	controller.arm('24 groups shown.', 0);
	clock.advance(1000);
	assert.deepEqual(updates, []);
	assert.equal(controller.isArmed, true);

	// Identical message + key after arm() is a no-op
	controller.update('24 groups shown.', 0);
	clock.advance(500);
	assert.deepEqual(updates, []);

	// Rapid filter typing coalesces to a single polite announcement after 300ms
	controller.update('18 groups shown.', 'q=t');
	clock.advance(120);
	controller.update('7 groups shown.', 'q=te');
	clock.advance(120);
	controller.update('3 groups shown.', 'q=tempe');
	clock.advance(299);
	assert.deepEqual(updates, []);

	clock.advance(1);
	assert.deepEqual(updates, ['3 groups shown.']);
	assert.equal(controller.current, '3 groups shown.');

	// Repeating an identical message with a new announceKey clears then re-inserts so screen readers re-announce
	controller.update('Copied to clipboard.', 1, 0);
	assert.deepEqual(updates, ['3 groups shown.', 'Copied to clipboard.']);

	controller.update('Copied to clipboard.', 2, 0);
	assert.deepEqual(updates, ['3 groups shown.', 'Copied to clipboard.', '']);

	clock.advance(DEFAULT_REANNOUNCE_GAP_MS);
	assert.deepEqual(updates, [
		'3 groups shown.',
		'Copied to clipboard.',
		'',
		'Copied to clipboard.'
	]);

	// Empty message clears immediately without waiting for debounce
	controller.update('', 3);
	assert.equal(controller.current, '');

	// destroy() cancels pending timers and disarms
	controller.update('Should never fire.', 4);
	assert.equal(clock.pendingCount, 1);
	controller.destroy();
	assert.equal(clock.pendingCount, 0);
	clock.advance(1000);
	assert.equal(controller.isArmed, false);
	assert.equal(controller.current, '');
});

test('formatMerchCartStatus formats add, quantity change, and remove announcements with item counts and USD subtotals while preserving merchCart store API', () => {
	merchCart.clear();
	merchCart.add({
		variantId: 'var-1',
		productName: 'Neon Ride Tee',
		productImageUrl: '',
		variantName: 'Neon Ride Tee / L',
		optionValues: { Size: 'L' },
		partnerProvider: 'manual',
		priceCents: 2800,
		quantity: 1
	});

	/** @type {any[]} */
	let snapshot = [];
	const unsub = merchCart.subscribe((items) => {
		snapshot = items;
	});

	const addedMsg = formatMerchCartStatus({
		action: 'add',
		productName: 'Neon Ride Tee',
		variantName: 'Neon Ride Tee / L',
		quantity: 1,
		items: snapshot
	});
	assert.equal(
		addedMsg,
		'Added Neon Ride Tee (L) to cart (quantity 1). 1 item in cart, subtotal $28.00.'
	);

	merchCart.setQuantity('var-1', 3);
	const qtyMsg = formatMerchCartStatus({
		action: 'quantity',
		productName: 'Neon Ride Tee',
		variantName: 'L',
		quantity: 3,
		items: snapshot
	});
	assert.equal(
		qtyMsg,
		'Updated Neon Ride Tee (L) quantity to 3. 3 items in cart, subtotal $84.00.'
	);

	merchCart.remove('var-1');
	const emptyRemoveMsg = formatMerchCartStatus({
		action: 'remove',
		productName: 'Neon Ride Tee',
		variantName: 'L',
		items: snapshot
	});
	assert.equal(
		emptyRemoveMsg,
		'Removed Neon Ride Tee (L) from cart. Your cart is empty, subtotal $0.00.'
	);

	unsub();
});

test('LiveStatusRegion and CopyStatusButton compile cleanly for Svelte 5 client and SSR targets and respect Lane Lines square-border guardrails', () => {
	for (const relPath of [
		'src/lib/components/ui/LiveStatusRegion.svelte',
		'src/lib/components/ui/CopyStatusButton.svelte'
	]) {
		const source = readRepoFile(relPath);
		const clientCompiled = compile(source, {
			filename: relPath,
			generate: 'client'
		});
		const serverCompiled = compile(source, {
			filename: relPath,
			generate: 'server'
		});
		assert.ok(clientCompiled.js.code.length > 0, `${relPath} must compile for client`);
		assert.ok(serverCompiled.js.code.length > 0, `${relPath} must compile for server`);

		assert.ok(!/\brounded-/.test(source), `Expected ${relPath} to have zero rounded-* classes`);
		assert.ok(
			!/\bbackdrop-blur\b/.test(source),
			`Expected ${relPath} to have zero backdrop-blur classes`
		);
		assert.ok(
			!/\.focus\s*\(/.test(source),
			`Expected ${relPath} never to move focus on status updates (WCAG Failure F103)`
		);
	}

	const liveSource = readRepoFile('src/lib/components/ui/LiveStatusRegion.svelte');
	assert.match(liveSource, /role="status"/);
	assert.match(liveSource, /aria-live="polite"/);
	assert.doesNotMatch(
		liveSource,
		/<svelte:element|\{#if\s+(?:message|announcedText)\b/,
		'LiveStatusRegion container must hydrate in-place and stay pre-mounted unconditionally (W3C ARIA22)'
	);

	const copySource = readRepoFile('src/lib/components/ui/CopyStatusButton.svelte');
	assert.match(copySource, /<\/button>\s*<LiveStatusRegion/);
	assert.match(copySource, /aria-label=\{hasVisibleLabel\s*\?\s*undefined\s*:\s*ariaLabel\}/);
	assert.match(copySource, /<span class="sr-only">\{srOnlySuffix\}<\/span>/);
});

test('all directory, map, merch cart, and clipboard copy studio templates wire shared status primitives and preserve accessibility guardrails', () => {
	const liveRegionViews = [
		'src/routes/groups/+page.svelte',
		'src/lib/components/volunteer/VolunteerEventsExplorer.svelte',
		'src/routes/volunteer/groups/+page.svelte',
		'src/routes/ride/+page.svelte',
		'src/routes/learn/category/[slug]/+page.svelte',
		'src/routes/ride/widget/frame/+page.svelte',
		'src/lib/components/map/DirectoryMapExplorer.svelte',
		'src/routes/admin/groups/health/+page.svelte',
		'src/routes/merch/+page.svelte'
	];

	for (const relPath of liveRegionViews) {
		const source = readRepoFile(relPath);
		assert.match(
			source,
			/import LiveStatusRegion from '#lib\/components\/ui\/LiveStatusRegion\.svelte'/,
			`${relPath} must import LiveStatusRegion`
		);
		assert.match(source, /<LiveStatusRegion\b/, `${relPath} must render <LiveStatusRegion>`);
	}

	// Guardrail: volunteer/groups/+page.svelte exposes only one live counter
	const volunteerGroupsSource = readRepoFile('src/routes/volunteer/groups/+page.svelte');
	const volunteerGroupsLiveMatches = volunteerGroupsSource.match(/<LiveStatusRegion\b/g) ?? [];
	assert.equal(
		volunteerGroupsLiveMatches.length,
		1,
		'volunteer/groups/+page.svelte must expose only a single LiveStatusRegion'
	);
	assert.equal(
		(volunteerGroupsSource.match(/role="status"|aria-live=/g) ?? []).length,
		0,
		'volunteer/groups/+page.svelte must not duplicate inline role="status" or aria-live attributes'
	);

	// Guardrail: merch/+page.svelte pre-mounts polite status regions in both main catalog and top-layer #mobile-cart-dialog
	const merchSource = readRepoFile('src/routes/merch/+page.svelte');
	assert.equal(
		(merchSource.match(/<LiveStatusRegion\b/g) ?? []).length,
		2,
		'merch/+page.svelte must mount LiveStatusRegion for both page catalog and mobile modal cart'
	);
	assert.match(
		merchSource,
		/<dialog[\s\S]*?id="mobile-cart-dialog"[\s\S]*?<LiveStatusRegion\b[\s\S]*?<\/dialog>/,
		'merch/+page.svelte must pre-mount LiveStatusRegion inside #mobile-cart-dialog so showModal() inertness does not silence modal cart updates'
	);

	// Guardrail: calendar month headings keep existing aria-live="polite" aria-atomic="true"
	for (const calendarView of [
		'src/lib/components/volunteer/VolunteerEventsExplorer.svelte',
		'src/routes/ride/+page.svelte'
	]) {
		const source = readRepoFile(calendarView);
		assert.match(
			source,
			/<h3[^>]*aria-live="polite"[^>]*aria-atomic="true"/,
			`${calendarView} must preserve its polite calendar month heading`
		);
	}

	// Guardrail: DirectoryMapExplorer keeps zero rounded-* and backdrop-blur classes
	const mapExplorerSource = readRepoFile('src/lib/components/map/DirectoryMapExplorer.svelte');
	assert.ok(!/\brounded-/.test(mapExplorerSource));
	assert.ok(!/\bbackdrop-blur\b/.test(mapExplorerSource));

	// Copy studios adopt CopyStatusButton and drop duplicated copy timer state
	const copyStudios = [
		[
			'src/routes/ride/widget/+page.svelte',
			3,
			/\bcopyUrlState\b|\bcopyBuilderState\b|\bcopyCodeState\b|\bcopyText\b/
		],
		[
			'src/lib/components/groups/GroupSiteDomainManager.svelte',
			2,
			/\blet\s+copied\b|\bcopyTimer\b|\bcopyValue\b/
		],
		['src/routes/groups/[slug]/manage/email/+page.svelte', 2, /\bcopiedDns\b|\bcopyDns\b/],
		['src/routes/admin/signature/+page.svelte', 1, /\blet\s+copied\b|\bcopyTimer\b|\bcopyHtml\b/],
		['src/routes/admin/groups/outreach/+page.svelte', 2, /\bcopiedGroupId\b|\bcopyClaimLink\b/],
		[
			'src/routes/learn/safer-cycling-better-messages/+page.svelte',
			1,
			/\bpretestCopied\b|\bcopyPretest\b/
		]
	];

	for (const [relPath, expectedCount, forbiddenStatePattern] of copyStudios) {
		const source = readRepoFile(/** @type {string} */ (relPath));
		assert.match(
			source,
			/import CopyStatusButton from '#lib\/components\/ui\/CopyStatusButton\.svelte'/,
			`${relPath} must import CopyStatusButton`
		);
		assert.equal(
			(source.match(/<CopyStatusButton\b/g) ?? []).length,
			expectedCount,
			`${relPath} must render ${expectedCount} CopyStatusButton instance(s)`
		);
		assert.doesNotMatch(
			source,
			/** @type {RegExp} */ (forbiddenStatePattern),
			`${relPath} must remove duplicated copy state/timers`
		);
	}

	// Guardrail: /groups filter navigation delegates to createDirectoryUrlSyncController with SvelteKit 3 reset: false so active input retains focus (WCAG F103)
	const groupsSource = readRepoFile('src/routes/groups/+page.svelte');
	assert.match(groupsSource, /createDirectoryUrlSyncController\(\{\s*goto\s*\}\)/);
	assert.doesNotMatch(groupsSource, /keepFocus|noScroll/);

	const directoryUrlStateSource = readRepoFile('src/lib/url/directoryUrlState.js');
	assert.match(
		directoryUrlStateSource,
		/goto\(target,\s*\{\s*(?:replace:\s*true|replaceState:\s*true|replace),\s*reset:\s*false\s*\}\)/
	);
	assert.doesNotMatch(directoryUrlStateSource, /keepFocus|noScroll/);

	// Guardrail: /learn/safer-cycling-better-messages mounts CopyStatusButton with explicit messages and restores focus to #report-search
	const safetyReportSource = readRepoFile(
		'src/routes/learn/safer-cycling-better-messages/+page.svelte'
	);
	assert.match(
		safetyReportSource,
		/<CopyStatusButton[\s\S]*?class="primary-link"[\s\S]*?label="Copy these questions"[\s\S]*?copiedLabel="Copied ✓"[\s\S]*?errorLabel="Copy failed"[\s\S]*?showIcon=\{false\}[\s\S]*?successMessage="[^"]+"[\s\S]*?errorMessage="[^"]+"[\s\S]*?\/>/,
		'safer-cycling-better-messages/+page.svelte must configure CopyStatusButton with explicit labels and live status messages'
	);
	assert.match(
		safetyReportSource,
		/<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">/,
		'safer-cycling-better-messages/+page.svelte must preserve its persistent search role="status" element'
	);
	assert.match(
		safetyReportSource,
		/bind:this=\{searchInputEl\}/,
		'safer-cycling-better-messages/+page.svelte must bind searchInputEl to #report-search'
	);

	// Guardrail: microsite host layout wrapper resolution remains intact
	const hostSource = readRepoFile('src/lib/microsites/host.js');
	assert.match(hostSource, /export function resolveRootLayoutWrapperMode\b/);
});
