import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const BASE_TIERS = [
	{
		id: 'tier-supporter',
		name: 'Supporter',
		description: 'Support local advocacy and group rides.',
		billing_type: 'recurring',
		amount_cents: 1000,
		monthly_amount_cents: 1000,
		annual_amount_cents: 10000,
		allow_custom_amount: false,
		is_active: true,
		sort_order: 0
	},
	{
		id: 'tier-champion',
		name: 'Champion',
		description: 'Extra support for community bike programs.',
		billing_type: 'recurring',
		amount_cents: 2500,
		monthly_amount_cents: 2500,
		annual_amount_cents: 24000,
		allow_custom_amount: false,
		is_active: true,
		sort_order: 1
	}
];

const PUBLIC_JOIN_PAGE_DATA = {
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
			default_tier_id: 'tier-supporter',
			cta_label: null,
			contribution_mode: 'paid',
			policy_markdown: null
		},
		tiers: BASE_TIERS,
		form_fields: [],
		stripe_connection: {
			charges_enabled: true,
			payouts_enabled: true,
			details_submitted: true
		}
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

const PRIVATE_PENDING_APPLICATION_PAGE_DATA = {
	...PUBLIC_JOIN_PAGE_DATA,
	program_data: {
		...PUBLIC_JOIN_PAGE_DATA.program_data,
		program: {
			...PUBLIC_JOIN_PAGE_DATA.program_data.program,
			access_mode: 'private_request'
		}
	},
	current_user_id: 'user-123',
	current_user_email: 'rider@example.com',
	current_user_profile: {
		full_name: 'Alex Rider',
		email: 'rider@example.com',
		phone: ''
	},
	my_applications: [
		{
			id: 'app-1',
			status: 'submitted',
			selected_tier_id: 'tier-supporter',
			billing_interval: 'year',
			submitted_at: '2026-06-01T12:00:00Z'
		}
	]
};

const ACTIVE_MEMBER_TIER_CHANGE_PAGE_DATA = {
	...PUBLIC_JOIN_PAGE_DATA,
	current_user_id: 'user-123',
	current_user_email: 'rider@example.com',
	current_user_profile: {
		full_name: 'Alex Rider',
		email: 'rider@example.com',
		phone: ''
	},
	has_stripe_subscription: true,
	my_memberships: [
		{
			id: 'mem-1',
			tier_id: 'tier-supporter',
			status: 'active',
			billing_interval: 'month',
			started_at: '2026-01-15T12:00:00Z',
			renews_at: '2026-07-15T12:00:00Z',
			cancel_at_period_end: false
		}
	]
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

/**
 * Evaluates computed foreground/background RGB and WCAG contrast ratio for a
 * container + child `<svg>` icon pair in the browser.
 *
 * @param {import('playwright').Page} page
 * @param {string} containerSelector
 */
async function measureIconsInContainers(page, containerSelector) {
	return page.evaluate((selector) => {
		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true });
		if (!ctx) throw new Error('Unable to acquire 2d canvas context');

		/** @param {string} cssColor */
		const toRgb = (cssColor) => {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = '#000000';
			ctx.fillStyle = cssColor;
			ctx.fillRect(0, 0, 1, 1);
			const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
			return { r, g, b };
		};

		/** @param {{ r: number, g: number, b: number }} rgb */
		const relativeLuminance = ({ r, g, b }) => {
			const toLinear = (channel) => {
				const c = channel / 255;
				return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
			};
			return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
		};

		/**
		 * @param {{ r: number, g: number, b: number }} fg
		 * @param {{ r: number, g: number, b: number }} bg
		 */
		const contrastRatio = (fg, bg) => {
			const l1 = relativeLuminance(fg);
			const l2 = relativeLuminance(bg);
			return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
		};

		return Array.from(document.querySelectorAll(selector)).map((container) => {
			const svg = container.querySelector('svg');
			const containerStyle = getComputedStyle(container);
			const svgStyle = svg ? getComputedStyle(svg) : containerStyle;
			const bg = toRgb(containerStyle.backgroundColor);
			const fg = toRgb(svgStyle.color);
			const heading =
				container
					.closest('.section-header')
					?.querySelector('.section-title')
					?.textContent?.trim() ||
				container.closest('.tier-card-header')?.querySelector('.tier-name')?.textContent?.trim() ||
				container.className;
			return {
				label: heading,
				className: container.className,
				hasSvg: Boolean(svg),
				fg,
				bg,
				contrast: contrastRatio(fg, bg)
			};
		});
	}, containerSelector);
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'membership-a11y-vite-'));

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
		'virtual:membership-a11y-harness': `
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
								user: data?.current_user_id ? { id: data.current_user_id, email: data.current_user_email } : null,
								userProfile: data?.current_user_profile || null,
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
				name: 'membership-a11y-virtuals',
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
				input: 'virtual:membership-a11y-harness',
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

test('/groups/[slug]/membership join flow exposes billing toggle ARIA state and high-contrast yellow icons', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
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

		await page.evaluate(async (data) => {
			await /** @type {any} */ (globalThis).__mountMembership({
				data,
				path: '/groups/tempe-bicycle-action-group/membership'
			});
		}, PUBLIC_JOIN_PAGE_DATA);

		const toggleGroup = page.locator(
			'.billing-toggle[role="group"][aria-label="Billing interval"]'
		);
		assert.equal(await toggleGroup.count(), 1, 'Expected billing toggle group with ARIA label');

		const monthlyBtn = toggleGroup.locator('button', { hasText: 'Monthly' });
		const annualBtn = toggleGroup.locator('button', { hasText: 'Annual' });

		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'true');
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'false');

		await annualBtn.click();
		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'false');
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'true');

		await monthlyBtn.click();
		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'true');
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'false');

		// Choose Your Tier yellow section ring + tier card icons
		const sectionIcons = await measureIconsInContainers(
			page,
			'.tier-selection-card .section-icon-ring'
		);
		assert.equal(sectionIcons.length, 1, 'Expected Choose Your Tier section icon ring');
		assert.ok(sectionIcons[0].hasSvg, 'Expected SVG icon inside Choose Your Tier ring');
		assert.ok(
			sectionIcons[0].contrast >= 15,
			`Expected >= 15:1 contrast for Choose Your Tier icon, got ${sectionIcons[0].contrast.toFixed(2)}:1 (fg=${JSON.stringify(sectionIcons[0].fg)}, bg=${JSON.stringify(sectionIcons[0].bg)})`
		);

		const tierIcons = await measureIconsInContainers(page, '.tier-icon');
		assert.equal(tierIcons.length, 2, 'Expected two tier icons');
		for (const icon of tierIcons) {
			assert.ok(icon.hasSvg, `Expected SVG icon inside tier card ${icon.label}`);
			assert.ok(
				icon.contrast >= 15,
				`Expected >= 15:1 contrast for tier icon "${icon.label}", got ${icon.contrast.toFixed(2)}:1 (fg=${JSON.stringify(icon.fg)}, bg=${JSON.stringify(icon.bg)})`
			);
		}
	} finally {
		await context.close();
	}
});

test('/groups/[slug]/membership private pending application locks billing interval ARIA state, fixes Application History contrast, and keeps private ring icon white', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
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

		await page.evaluate(async (data) => {
			await /** @type {any} */ (globalThis).__mountMembership({
				data,
				path: '/groups/tempe-bicycle-action-group/membership'
			});
		}, PRIVATE_PENDING_APPLICATION_PAGE_DATA);

		const toggleGroup = page.locator(
			'.billing-toggle[role="group"][aria-label="Billing interval"]'
		);
		assert.equal(await toggleGroup.count(), 1, 'Expected billing toggle group in private flow');

		const monthlyBtn = toggleGroup.locator('button', { hasText: 'Monthly' });
		const annualBtn = toggleGroup.locator('button', { hasText: 'Annual' });

		// Application locked to annual interval
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'true');
		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'false');
		assert.equal(await monthlyBtn.isDisabled(), true);
		assert.equal(await annualBtn.isDisabled(), false);

		// Application History yellow section ring uses dark surface-950 icon
		const historyIcons = await measureIconsInContainers(
			page,
			'.history-section .section-icon-ring'
		);
		assert.equal(historyIcons.length, 1, 'Expected Application History section icon ring');
		assert.equal(historyIcons[0].label, 'Application History');
		assert.ok(
			historyIcons[0].contrast >= 15,
			`Expected >= 15:1 contrast for Application History icon, got ${historyIcons[0].contrast.toFixed(2)}:1`
		);

		// Private section ring on dark pink (--color-tertiary-500) preserves white icon
		const privateIcons = await measureIconsInContainers(page, '.section-icon-ring.private');
		assert.equal(privateIcons.length, 1, 'Expected private section icon ring');
		assert.ok(privateIcons[0].hasSvg, 'Expected SVG inside private section icon ring');
		assert.deepEqual(
			privateIcons[0].fg,
			{ r: 255, g: 255, b: 255 },
			`Expected .section-icon-ring.private icon to stay white, got ${JSON.stringify(privateIcons[0].fg)}`
		);
		assert.ok(
			privateIcons[0].contrast >= 3,
			`Expected >= 3:1 contrast for white icon on .section-icon-ring.private, got ${privateIcons[0].contrast.toFixed(2)}:1`
		);
	} finally {
		await context.close();
	}
});

test('/groups/[slug]/membership active member tier-change flow exposes billing toggle ARIA state and high-contrast Membership History & tier icons', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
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

		await page.evaluate(async (data) => {
			await /** @type {any} */ (globalThis).__mountMembership({
				data,
				path: '/groups/tempe-bicycle-action-group/membership'
			});
		}, ACTIVE_MEMBER_TIER_CHANGE_PAGE_DATA);

		const toggleGroup = page.locator(
			'.change-tiers-section .billing-toggle[role="group"][aria-label="Billing interval"]'
		);
		assert.equal(await toggleGroup.count(), 1, 'Expected billing toggle group in tier-change flow');

		const monthlyBtn = toggleGroup.locator('button', { hasText: 'Monthly' });
		const annualBtn = toggleGroup.locator('button', { hasText: 'Annual' });

		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'true');
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'false');

		await annualBtn.click();
		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'false');
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'true');

		await monthlyBtn.click();
		assert.equal(await monthlyBtn.getAttribute('aria-pressed'), 'true');
		assert.equal(await annualBtn.getAttribute('aria-pressed'), 'false');

		// Tier icons in Change Tier grid
		const tierIcons = await measureIconsInContainers(page, '.change-tiers-section .tier-icon');
		assert.equal(tierIcons.length, 2, 'Expected two tier icons in tier-change flow');
		for (const icon of tierIcons) {
			assert.ok(
				icon.contrast >= 15,
				`Expected >= 15:1 contrast for tier-change icon "${icon.label}", got ${icon.contrast.toFixed(2)}:1`
			);
		}

		// Membership History yellow section ring
		const historyIcons = await measureIconsInContainers(
			page,
			'.history-section .section-icon-ring'
		);
		assert.equal(historyIcons.length, 1, 'Expected Membership History section icon ring');
		assert.equal(historyIcons[0].label, 'Membership History');
		assert.ok(
			historyIcons[0].contrast >= 15,
			`Expected >= 15:1 contrast for Membership History icon, got ${historyIcons[0].contrast.toFixed(2)}:1`
		);

		// Active membership icon ring preserves white icon
		const activeIcons = await measureIconsInContainers(page, '.active-icon-ring');
		assert.equal(activeIcons.length, 1, 'Expected active membership icon ring');
		assert.deepEqual(
			activeIcons[0].fg,
			{ r: 255, g: 255, b: 255 },
			`Expected .active-icon-ring icon to stay white, got ${JSON.stringify(activeIcons[0].fg)}`
		);
	} finally {
		await context.close();
	}
});
