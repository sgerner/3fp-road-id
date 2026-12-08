import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const MOBILE_VIEWPORTS = [
	{ width: 320, height: 568 },
	{ width: 360, height: 800 },
	{ width: 375, height: 667 }
];

const HANDOFF_PAGE_DATA = {
	group: {
		id: 'group-oakland',
		slug: 'oakland-bike-east-bay-ca',
		name: 'Bike East Bay',
		website_url: 'https://bikeeastbay.org/membership',
		logo_url: null,
		how_to_join_instructions: null
	},
	is_claimed: false,
	program_data: {
		program: null,
		tiers: [],
		form_fields: [],
		stripe_connection: null
	},
	my_applications: [],
	my_memberships: [],
	my_tier_change_requests: [],
	current_user_profile: null,
	current_user_email: null,
	handoff_contact: null,
	current_user_id: null,
	has_stripe_subscription: false,
	payment_redirect: null,
	turnstile_enabled: false
};

const LONG_HOSTNAME_HANDOFF_PAGE_DATA = {
	...HANDOFF_PAGE_DATA,
	group: {
		...HANDOFF_PAGE_DATA.group,
		slug: 'long-hostname-club',
		name: 'East Bay Regional Cycling Coalition',
		website_url:
			'https://membership-portal.east-bay-regional-cycling-advocacy-coalition.example.org/join'
	}
};

const NATIVE_FREE_JOIN_PAGE_DATA = {
	group: {
		id: 'group-tempe',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		website_url: 'https://biketempe.org',
		logo_url: null,
		how_to_join_instructions: null
	},
	is_claimed: true,
	program_data: {
		program: {
			id: 'program-tempe',
			group_id: 'group-tempe',
			enabled: true,
			access_mode: 'public',
			default_tier_id: 'tier-follow',
			cta_label: null,
			contribution_mode: 'donation',
			policy_markdown: null
		},
		tiers: [
			{
				id: 'tier-follow',
				name: 'Follow',
				description: 'Stay up to date with rides and advocacy updates.',
				billing_type: 'recurring',
				amount_cents: 0,
				monthly_amount_cents: 0,
				annual_amount_cents: 0,
				allow_custom_amount: false,
				is_active: true,
				sort_order: 0
			}
		],
		form_fields: [],
		stripe_connection: null
	},
	my_applications: [],
	my_memberships: [],
	my_tier_change_requests: [],
	current_user_profile: null,
	current_user_email: null,
	handoff_contact: null,
	current_user_id: null,
	has_stripe_subscription: false,
	payment_redirect: null,
	turnstile_enabled: false
};

const NATIVE_PAID_JOIN_PAGE_DATA = {
	...NATIVE_FREE_JOIN_PAGE_DATA,
	program_data: {
		...NATIVE_FREE_JOIN_PAGE_DATA.program_data,
		program: {
			...NATIVE_FREE_JOIN_PAGE_DATA.program_data.program,
			default_tier_id: 'tier-supporter'
		},
		tiers: [
			{
				id: 'tier-supporter',
				name: 'Supporter',
				description: 'Annual supporter membership.',
				billing_type: 'recurring',
				amount_cents: 2500,
				monthly_amount_cents: 500,
				annual_amount_cents: 2500,
				allow_custom_amount: false,
				is_active: true,
				sort_order: 0
			}
		],
		stripe_connection: {
			charges_enabled: true,
			payouts_enabled: true,
			details_submitted: true
		}
	}
};

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

/**
 * @param {import('node:test').TestContext} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		/** @type {string[]} */
		const candidates = [];
		const cacheDirs = [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			join(homedir(), '.cache/ms-playwright')
		];
		for (const baseDir of cacheDirs) {
			if (!baseDir || !existsSync(baseDir)) continue;
			for (const entry of readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'membership-mobile-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/groups/tempe-bicycle-action-group/membership');
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				state: {},
				error: null
			};
			export const navigating = { to: null };
		`,
		'$app/env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export async function goto(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'virtual:membership-mobile-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import MembershipPage from '/src/routes/groups/[slug]/membership/+page.svelte';

			let activeInstance = null;

			globalThis.__mountMembership = async ({ data, path }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				const routePath = path || '/groups/' + (data?.group?.slug || 'club') + '/membership';
				window.history.replaceState(null, '', routePath);
				globalThis.__ROUTE_HREF = new URL(routePath, window.location.origin).href;
				globalThis.__PAGE_DATA = data;

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-membership-leaf></div>',
					setup(target) {
						const leaf = mount(MembershipPage, { target, props: { data } });
						return () => unmount(leaf);
					}
				}));

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: null,
								userProfile: null,
								ownedGroups: [],
								claimedCodes: [],
								isMicrosite: false,
								turnstileEnabled: false
							},
							children: pageSnippet
						}
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__MEMBERSHIP_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'membership-mobile-virtuals',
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
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:membership-mobile-harness',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}

	const appHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/__harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/__harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		if (url.pathname.endsWith('.webp') || url.pathname.endsWith('.png')) {
			res.writeHead(200, { 'content-type': 'image/svg+xml' });
			res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(appHtml);
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		close: async () => {
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(clientCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('/groups/[slug]/membership source preserves 44px handoff link rules, mobile padding breakpoints, word-break, and whitespace-normal', () => {
	const source = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/membership/+page.svelte'),
		'utf8'
	);

	assert.match(
		source,
		/\.handoff-destination-link\s*\{[\s\S]*?display:\s*inline-flex;[\s\S]*?align-items:\s*center;[\s\S]*?min-height:\s*2\.75rem;[\s\S]*?word-break:\s*break-word;/
	);
	assert.match(source, /\.membership-page\s*\{[\s\S]*?padding:\s*0\.5rem 0 1\.5rem;/);
	assert.match(
		source,
		/data-testid="guest-magic-link-submit"[\s\S]*?px-3 py-4 text-center text-xs whitespace-normal sm:px-7 sm:text-base/
	);
});

test('/groups/[slug]/membership handoff link meets 44px touch height with 0px overflow across mobile viewports', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		reducedMotion: 'reduce'
	});

	try {
		const page = await context.newPage();
		await page.goto(`${sharedHarness.origin}/groups/oakland-bike-east-bay-ca/membership`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__MEMBERSHIP_HARNESS_READY),
			null,
			{ timeout: 15000 }
		);

		for (const viewport of MOBILE_VIEWPORTS) {
			await page.setViewportSize(viewport);
			await page.evaluate(async (data) => {
				await /** @type {any} */ (globalThis).__mountMembership({
					data,
					path: '/groups/oakland-bike-east-bay-ca/membership'
				});
			}, HANDOFF_PAGE_DATA);

			const metrics = await page.evaluate(() => {
				const link = document.querySelector('.handoff-destination-link');
				const linkRect = link?.getBoundingClientRect();
				return {
					scrollWidth: document.documentElement.scrollWidth,
					linkHeight: linkRect?.height ?? 0,
					linkWidth: linkRect?.width ?? 0
				};
			});

			assert.equal(
				metrics.scrollWidth,
				viewport.width,
				`Expected 0px horizontal overflow on handoff page at ${viewport.width}x${viewport.height}, got scrollWidth=${metrics.scrollWidth}`
			);
			assert.ok(
				metrics.linkHeight >= 44,
				`Expected .handoff-destination-link height >= 44px at ${viewport.width}x${viewport.height}, got ${metrics.linkHeight}px`
			);
		}

		// Long external hostname wraps without horizontal overflow at 320x568
		await page.setViewportSize({ width: 320, height: 568 });
		await page.evaluate(async (data) => {
			await /** @type {any} */ (globalThis).__mountMembership({
				data,
				path: '/groups/long-hostname-club/membership'
			});
		}, LONG_HOSTNAME_HANDOFF_PAGE_DATA);

		const longHostMetrics = await page.evaluate(() => {
			const link = document.querySelector('.handoff-destination-link');
			const row = document.querySelector('.handoff-destination-row');
			const linkRect = link?.getBoundingClientRect();
			const rowRect = row?.getBoundingClientRect();
			return {
				scrollWidth: document.documentElement.scrollWidth,
				linkHeight: linkRect?.height ?? 0,
				linkRight: linkRect?.right ?? 0,
				rowRight: rowRect?.right ?? 0
			};
		});

		assert.equal(
			longHostMetrics.scrollWidth,
			320,
			`Expected 0px horizontal overflow for long external hostname at 320x568, got scrollWidth=${longHostMetrics.scrollWidth}`
		);
		assert.ok(
			longHostMetrics.linkHeight >= 44,
			`Expected long-hostname .handoff-destination-link height >= 44px, got ${longHostMetrics.linkHeight}px`
		);
		assert.ok(
			longHostMetrics.linkRight <= longHostMetrics.rowRight + 1,
			`Expected long-hostname link (${longHostMetrics.linkRight}px) to stay inside row (${longHostMetrics.rowRight}px)`
		);
	} finally {
		await context.close();
	}
});

test('/groups/[slug]/membership native form inputs exceed 255px at 320px width with 0px overflow across mobile viewports and unchanged tablet/desktop padding', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		reducedMotion: 'reduce'
	});

	try {
		const page = await context.newPage();
		await page.goto(`${sharedHarness.origin}/groups/tempe-bicycle-action-group/membership`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__MEMBERSHIP_HARNESS_READY),
			null,
			{ timeout: 15000 }
		);

		for (const viewport of MOBILE_VIEWPORTS) {
			await page.setViewportSize(viewport);
			await page.evaluate(async (data) => {
				await /** @type {any} */ (globalThis).__mountMembership({
					data,
					path: '/groups/tempe-bicycle-action-group/membership'
				});
			}, NATIVE_FREE_JOIN_PAGE_DATA);

			const metrics = await page.evaluate(() => {
				const nameInput = document.getElementById('membership-contact-name');
				const emailInput = document.getElementById('membership-contact-email');
				const phoneInput = document.getElementById('membership-contact-phone');
				const submitBtn = document.querySelector('[data-testid="guest-magic-link-submit"]');
				return {
					scrollWidth: document.documentElement.scrollWidth,
					nameWidth: nameInput?.getBoundingClientRect().width ?? 0,
					emailWidth: emailInput?.getBoundingClientRect().width ?? 0,
					phoneWidth: phoneInput?.getBoundingClientRect().width ?? 0,
					submitHeight: submitBtn?.getBoundingClientRect().height ?? 0,
					submitWidth: submitBtn?.getBoundingClientRect().width ?? 0
				};
			});

			assert.equal(
				metrics.scrollWidth,
				viewport.width,
				`Expected 0px horizontal overflow on native join page at ${viewport.width}x${viewport.height}, got scrollWidth=${metrics.scrollWidth}`
			);
			assert.ok(
				metrics.nameWidth > 255,
				`Expected #membership-contact-name width > 255px at ${viewport.width}x${viewport.height}, got ${metrics.nameWidth}px`
			);
			assert.ok(
				metrics.emailWidth > 255,
				`Expected #membership-contact-email width > 255px at ${viewport.width}x${viewport.height}, got ${metrics.emailWidth}px`
			);
			assert.ok(
				metrics.phoneWidth > 255,
				`Expected #membership-contact-phone width > 255px at ${viewport.width}x${viewport.height}, got ${metrics.phoneWidth}px`
			);
			assert.ok(
				metrics.submitHeight >= 44 && metrics.submitHeight < 65,
				`Expected single-line submit button at ${viewport.width}x${viewport.height}, got height=${metrics.submitHeight}px`
			);
		}

		// Paid checkout label still wraps safely at 320x568 without horizontal overflow
		await page.setViewportSize({ width: 320, height: 568 });
		await page.evaluate(async (data) => {
			await /** @type {any} */ (globalThis).__mountMembership({
				data,
				path: '/groups/tempe-bicycle-action-group/membership'
			});
		}, NATIVE_PAID_JOIN_PAGE_DATA);

		const paidMetrics = await page.evaluate(() => {
			const submitBtn = document.querySelector('[data-testid="guest-magic-link-submit"]');
			const card = document.querySelector('.join-card');
			return {
				scrollWidth: document.documentElement.scrollWidth,
				submitText: (submitBtn?.textContent || '').replace(/\s+/g, ' ').trim(),
				submitRight: submitBtn?.getBoundingClientRect().right ?? 0,
				cardRight: card?.getBoundingClientRect().right ?? 0
			};
		});
		assert.equal(paidMetrics.scrollWidth, 320, 'Expected 0px overflow for paid checkout CTA');
		assert.match(paidMetrics.submitText, /Email Magic Link to Continue to Checkout/i);
		assert.ok(
			paidMetrics.submitRight <= paidMetrics.cardRight + 1,
			`Expected paid submit button (${paidMetrics.submitRight}px) to stay inside card (${paidMetrics.cardRight}px)`
		);

		// Tablet/desktop (768x1024) preserves existing padding values
		await page.setViewportSize({ width: 768, height: 1024 });
		await page.waitForTimeout(50);
		const desktopPadding = await page.evaluate(() => {
			const pageEl = document.querySelector('.membership-page');
			const joinContent = document.querySelector('.join-content');
			const sectionHeader = document.querySelector('.section-header');
			return {
				pagePaddingLeft: pageEl ? parseFloat(getComputedStyle(pageEl).paddingLeft) : 0,
				joinContentPaddingLeft: joinContent
					? parseFloat(getComputedStyle(joinContent).paddingLeft)
					: 0,
				sectionHeaderPaddingLeft: sectionHeader
					? parseFloat(getComputedStyle(sectionHeader).paddingLeft)
					: 0
			};
		});
		assert.ok(
			desktopPadding.pagePaddingLeft >= 24,
			`Expected .membership-page padding >= 24px (1.5rem) at 768px, got ${desktopPadding.pagePaddingLeft}px`
		);
		assert.ok(
			desktopPadding.joinContentPaddingLeft >= 20,
			`Expected .join-content padding >= 20px (1.25rem) at 768px, got ${desktopPadding.joinContentPaddingLeft}px`
		);
		assert.ok(
			desktopPadding.sectionHeaderPaddingLeft >= 20,
			`Expected .section-header padding >= 20px (1.25rem) at 768px, got ${desktopPadding.sectionHeaderPaddingLeft}px`
		);
	} finally {
		await context.close();
	}
});
