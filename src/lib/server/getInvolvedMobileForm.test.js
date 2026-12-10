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

const LIVE_OPPORTUNITIES_FIXTURE = [
	{
		id: 'opp-board',
		title: 'Join the 3FP Board',
		description:
			'Help shape safer streets strategy for riders across our region.\n- Lead or co-lead one focused project in safety, education, community development, or advocacy.\n- Attend board meetings every 3 months and help keep momentum between meetings.\n- Expand your impact with organization support, community connections, and shared tools.'
	},
	{
		id: 'opp-social',
		title: 'Social Media',
		description:
			'Use storytelling to inspire riders and grow awareness of safer cycling.\n- Create and share posts that highlight events, campaigns, and rider voices.\n- Turn community wins into content that motivates action.\n- Help more people discover where and how to get involved.'
	},
	{
		id: 'opp-ambassador',
		title: 'Local Ambassador',
		description:
			"Be a trusted connector for your local cycling community.\n- We'll send a starter kit of 3FP merch to help with outreach.\n- Keep rides, groups, and volunteer opportunities up-to-date on the website.\n- Welcome new riders and point people to the right resources and events."
	}
];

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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'get-involved-mobile-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/get-involved');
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
			export function enhance(formElement, submit = () => {}) {
				async function handleSubmit(event) {
					event.preventDefault();
					const formData = new FormData(formElement);
					let cancelled = false;
					const controller = new AbortController();
					const submitInput = {
						action: new URL(
							formElement.getAttribute('action') || window.location.href,
							window.location.href
						),
						formData,
						formElement,
						controller,
						submitter: event.submitter ?? null,
						cancel() {
							cancelled = true;
						}
					};
					const callback = await submit(submitInput);
					if (cancelled) return;
					globalThis.__LAST_SUBMITTED_ENTRIES = Array.from(formData.entries());
					if (typeof callback === 'function') {
						await callback({
							action: submitInput.action,
							formData,
							formElement,
							result: {
								type: 'success',
								status: 200,
								data: {
									interestSuccess: 'Thanks! We received your interest and will follow up soon.'
								}
							},
							update: async () => {}
						});
					}
				}
				formElement.addEventListener('submit', handleSubmit);
				return {
					destroy() {
						formElement.removeEventListener('submit', handleSubmit);
					}
				};
			}
		`,
		'virtual:get-involved-mobile-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import GetInvolvedPage from '/src/routes/get-involved/+page.svelte';

			let activeInstance = null;

			globalThis.__mountGetInvolved = async ({ data, form = null }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', '/get-involved');
				globalThis.__ROUTE_HREF = new URL('/get-involved', window.location.origin).href;
				globalThis.__PAGE_DATA = data;
				globalThis.__LAST_SUBMITTED_ENTRIES = null;

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-get-involved-leaf></div>',
					setup(target) {
						const leaf = mount(GetInvolvedPage, { target, props: { data, form } });
						return () => unmount(leaf);
					}
				}));

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: data?.user ?? null,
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

			window.__GET_INVOLVED_HARNESS_READY = true;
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
				name: 'get-involved-mobile-virtuals',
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
				input: 'virtual:get-involved-mobile-harness',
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

test('/get-involved source preserves Lane Lines square geometry, scroll-margin-top, role="alert", and focusScrollTarget wiring', () => {
	const source = readFileSync(resolve(ROOT_DIR, 'src/routes/get-involved/+page.svelte'), 'utf8');

	assert.equal(
		/\brounded(?:-[a-z0-9[\]]+)?\b/.test(source),
		false,
		'/get-involved must keep strictly square Lane Lines corners'
	);
	assert.match(
		source,
		/import\s*\{\s*focusScrollTarget\s*\}\s*from\s*'#lib\/client\/focusTarget\.js'/
	);
	assert.match(
		source,
		/<section[\s\S]*?id="interest-form"[\s\S]*?scroll-mt-\[calc\(var\(--app-header-height,5rem\)\+1rem\)\]/
	);
	assert.match(source, /<fieldset[\s\S]*?name="opportunityIds"/);
	assert.doesNotMatch(source, /form="interest-submission-form"/);
	assert.match(source, /role="alert"/);
	assert.match(source, /Selected, go to form/);
	assert.match(source, /Apply for this role/);
	assert.match(source, /Signed in as[\s\S]*?Select one or more opportunities/i);
});

test('/get-involved clears sticky .app-header, compacts mobile poster, and keeps role selection + #fullName visible across 320x568..390x844', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		reducedMotion: 'reduce'
	});

	try {
		const page = await context.newPage();
		await page.goto(`${sharedHarness.origin}/get-involved`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__GET_INVOLVED_HARNESS_READY),
			null,
			{ timeout: 15000 }
		);

		const mobileViewports = [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 390, height: 844 }
		];

		for (const viewport of mobileViewports) {
			await page.setViewportSize(viewport);
			await page.evaluate(async (opportunities) => {
				await /** @type {any} */ (globalThis).__mountGetInvolved({
					data: {
						turnstileEnabled: false,
						user: null,
						prefill: { fullName: '', email: '', phone: '' },
						opportunities
					}
				});
			}, LIVE_OPPORTUNITIES_FIXTURE);

			// Click Hero "Raise your hand" jump link to #interest-form
			await page.locator('a[href="#interest-form"]').first().click();
			await page.waitForTimeout(50);

			const metrics = await page.evaluate(() => {
				const header = document.querySelector('.app-header');
				const interestSection = document.getElementById('interest-form');
				const poster = /** @type {HTMLElement | null} */ (
					interestSection?.querySelector('.bg-tertiary-500') ?? null
				);
				const threeFtMark = Array.from(poster?.querySelectorAll('p[aria-hidden="true"]') ?? [])[0];
				const firstFormRole = /** @type {HTMLElement | null} */ (
					document.querySelector('#interest-submission-form input[name="opportunityIds"]')
				);
				const fullNameInput = document.getElementById('fullName');

				const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
				const sectionRect = interestSection?.getBoundingClientRect();
				const posterRect = poster?.getBoundingClientRect();
				const roleRect = firstFormRole?.getBoundingClientRect();
				const fullNameRect = fullNameInput?.getBoundingClientRect();
				const computedScrollMargin = interestSection
					? parseFloat(window.getComputedStyle(interestSection).scrollMarginTop || '0')
					: 0;

				return {
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					scrollWidth: document.documentElement.scrollWidth,
					headerBottom,
					computedScrollMargin,
					sectionTop: sectionRect?.top ?? 0,
					posterHeight: posterRect?.height ?? 0,
					threeFtDisplay: threeFtMark ? window.getComputedStyle(threeFtMark).display : 'missing',
					roleTop: roleRect?.top ?? 0,
					roleBottom: roleRect?.bottom ?? 0,
					fullNameTop: fullNameRect?.top ?? 0,
					fullNameBottom: fullNameRect?.bottom ?? 0
				};
			});

			assert.equal(
				metrics.scrollWidth,
				viewport.width,
				`Expected 0px horizontal overflow at ${viewport.width}x${viewport.height}`
			);
			assert.ok(
				metrics.computedScrollMargin >= metrics.headerBottom,
				`Expected #interest-form scroll-margin-top (${metrics.computedScrollMargin}px) >= .app-header bottom (${metrics.headerBottom}px) at ${viewport.width}x${viewport.height}`
			);
			assert.ok(
				metrics.sectionTop >= metrics.headerBottom - 1,
				`Expected #interest-form top (${metrics.sectionTop}px) to clear .app-header (${metrics.headerBottom}px) at ${viewport.width}x${viewport.height}`
			);
			assert.equal(
				metrics.threeFtDisplay,
				'none',
				`Expected decorative 3FT mark hidden on mobile at ${viewport.width}x${viewport.height}`
			);
			assert.ok(
				metrics.posterHeight > 0 && metrics.posterHeight <= 210,
				`Expected compact mobile poster height <= 210px, got ${metrics.posterHeight}px at ${viewport.width}x${viewport.height}`
			);
			assert.ok(
				metrics.roleTop >= metrics.headerBottom && metrics.roleBottom <= viewport.height,
				`Expected role selection visible inside viewport at ${viewport.width}x${viewport.height}, got top=${metrics.roleTop} bottom=${metrics.roleBottom}`
			);
			assert.ok(
				metrics.fullNameTop >= metrics.headerBottom && metrics.fullNameBottom <= viewport.height,
				`Expected #fullName completely above the fold at ${viewport.width}x${viewport.height}, got top=${metrics.fullNameTop} bottom=${metrics.fullNameBottom}`
			);
		}

		// Desktop 1280x800 preserves two-column #interest-form layout and visible 3FT mark
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.waitForTimeout(50);
		const desktopMetrics = await page.evaluate(() => {
			const grid = document.querySelector('#interest-form > div');
			const poster = document.querySelector('#interest-form .bg-tertiary-500');
			const threeFtMark = poster?.querySelector('p[aria-hidden="true"]');
			const cols = grid ? window.getComputedStyle(grid).gridTemplateColumns : '';
			return {
				colCount: (cols.match(/\d+(?:\.\d+)?px/g) || []).length,
				threeFtDisplay: threeFtMark ? window.getComputedStyle(threeFtMark).display : 'missing'
			};
		});
		assert.equal(desktopMetrics.colCount, 2, 'Expected 2-column #interest-form layout at 1280x800');
		assert.equal(desktopMetrics.threeFtDisplay, 'block', 'Expected 3FT mark visible at 1280x800');
	} finally {
		await context.close();
	}
});

test('/get-involved renders a single checkbox fieldset, pre-selects via card buttons with focus transfer, submits non-duplicate IDs, and unifies the empty state', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		reducedMotion: 'reduce'
	});

	try {
		const page = await context.newPage();
		await page.goto(`${sharedHarness.origin}/get-involved`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__GET_INVOLVED_HARNESS_READY),
			null,
			{ timeout: 15000 }
		);

		await page.evaluate(async (opportunities) => {
			await /** @type {any} */ (globalThis).__mountGetInvolved({
				data: {
					turnstileEnabled: false,
					user: null,
					prefill: { fullName: '', email: '', phone: '' },
					opportunities
				}
			});
		}, LIVE_OPPORTUNITIES_FIXTURE);

		// 0. Exactly one opportunityIds checkbox per active role (all inside #interest-submission-form) and one #interest-form jump link
		assert.equal(
			await page.locator('input[name="opportunityIds"]').count(),
			LIVE_OPPORTUNITIES_FIXTURE.length,
			'Expected exactly one opportunityIds checkbox per active opportunity'
		);
		assert.equal(
			await page.locator('#interest-submission-form input[name="opportunityIds"]').count(),
			LIVE_OPPORTUNITIES_FIXTURE.length,
			'Expected all opportunityIds checkboxes to live inside #interest-submission-form'
		);
		assert.equal(
			await page
				.locator('section[aria-labelledby="opportunities-heading"] input[name="opportunityIds"]')
				.count(),
			0,
			'Expected zero opportunityIds checkboxes on opportunity cards'
		);
		assert.equal(
			await page.locator('a[href="#interest-form"]').count(),
			1,
			'Expected only one #interest-form jump link above the opportunities grid'
		);

		// 1. Validation error when no opportunity is chosen moves focus to first form role checkbox and renders role="alert"
		await page.locator('#fullName').fill('Alex Cyclist');
		await page.locator('#email').fill('alex@example.org');
		await page.locator('#interest-submission-form button[type="submit"]').click();

		const roleErrorBanner = page.locator('#interest-submission-form [role="alert"]');
		assert.equal(await roleErrorBanner.textContent(), 'Choose at least one opportunity.');
		const activeAfterMissingRole = await page.evaluate(() => document.activeElement?.id || '');
		assert.equal(
			activeAfterMissingRole,
			'form-opportunity-opp-board',
			'Expected focus to move to first opportunity checkbox inside #interest-submission-form'
		);

		// 2. Checking and unchecking a role inside #interest-submission-form updates the card button label and clears the role error
		const socialCardButton = page.locator(
			'section[aria-labelledby="opportunities-heading"] button[data-opportunity-id="opp-social"]'
		);
		assert.match((await socialCardButton.textContent()) || '', /Apply for this role/i);

		await page.locator('#form-opportunity-opp-social').check();
		assert.match((await socialCardButton.textContent()) || '', /Selected, go to form/i);
		assert.equal(await roleErrorBanner.count(), 0);

		await page.locator('#form-opportunity-opp-social').uncheck();
		assert.match((await socialCardButton.textContent()) || '', /Apply for this role/i);

		// 3. Clicking a card action button pre-selects the role inside #interest-submission-form and moves focus to #fullName clear of .app-header
		const ambassadorCardButton = page.locator(
			'section[aria-labelledby="opportunities-heading"] button[data-opportunity-id="opp-ambassador"]'
		);
		assert.match((await ambassadorCardButton.textContent()) || '', /Apply for this role/i);
		await ambassadorCardButton.click();

		assert.equal(await page.locator('#form-opportunity-opp-ambassador').isChecked(), true);
		assert.match((await ambassadorCardButton.textContent()) || '', /Selected, go to form/i);

		const postCardClickState = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const fullName = document.getElementById('fullName');
			return {
				activeId: document.activeElement?.id || '',
				headerBottom: header?.getBoundingClientRect().bottom ?? 0,
				fullNameTop: fullName?.getBoundingClientRect().top ?? 0
			};
		});
		assert.equal(postCardClickState.activeId, 'fullName');
		assert.ok(
			postCardClickState.fullNameTop >= postCardClickState.headerBottom - 1,
			`Expected #fullName (${postCardClickState.fullNameTop}px) to clear .app-header (${postCardClickState.headerBottom}px)`
		);

		// Clicking an already-selected card button keeps the role selected and focuses #fullName
		await ambassadorCardButton.click();
		assert.equal(await page.locator('#form-opportunity-opp-ambassador').isChecked(), true);
		assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'fullName');

		// 4. Empty name validation focuses #fullName; invalid email validation focuses #email
		await page.evaluate(() => {
			const formEl = /** @type {HTMLFormElement | null} */ (
				document.getElementById('interest-submission-form')
			);
			if (formEl) formEl.noValidate = true;
		});
		await page.locator('#fullName').fill('');
		await page.locator('#interest-submission-form button[type="submit"]').click();
		assert.equal(await roleErrorBanner.textContent(), 'Name is required.');
		assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'fullName');

		await page.locator('#fullName').fill('Alex Cyclist');
		await page.locator('#email').fill('invalid-email');
		await page.locator('#interest-submission-form button[type="submit"]').click();
		assert.equal(await roleErrorBanner.textContent(), 'A valid email is required.');
		assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'email');

		// 4b. Submitting valid form sends exact non-duplicate opportunityIds without Set deduplication
		await page.locator('#email').fill('alex@example.org');
		await page.locator('#interest-submission-form button[type="submit"]').click();
		const submittedEntries = await page.evaluate(
			() => /** @type {Array<[string, string]> | null} */ (globalThis.__LAST_SUBMITTED_ENTRIES)
		);
		assert.ok(Array.isArray(submittedEntries), 'Expected valid form submission to proceed');
		const submittedOpportunityIds = submittedEntries
			.filter(([key]) => key === 'opportunityIds')
			.map(([, val]) => String(val));
		assert.deepEqual(submittedOpportunityIds, ['opp-ambassador']);

		// 5. Signed-in state keeps role selection prompt alongside prefill message
		await page.evaluate(async (opportunities) => {
			await /** @type {any} */ (globalThis).__mountGetInvolved({
				data: {
					turnstileEnabled: false,
					user: { id: 'user-42', email: 'rider@3fp.org' },
					prefill: { fullName: 'Rider 42', email: 'rider@3fp.org', phone: '4805550199' },
					opportunities
				}
			});
		}, LIVE_OPPORTUNITIES_FIXTURE);
		const signedInPosterCopy = (
			(await page.locator('#interest-form .bg-tertiary-500').textContent()) || ''
		)
			.replace(/\s+/g, ' ')
			.trim();
		assert.match(signedInPosterCopy, /Signed in as rider@3fp\.org/i);
		assert.match(signedInPosterCopy, /Select one or more opportunities/i);

		// 6. Empty opportunities state hides #interest-form + jump links and renders a single unified empty state
		await page.evaluate(async () => {
			await /** @type {any} */ (globalThis).__mountGetInvolved({
				data: {
					turnstileEnabled: false,
					user: null,
					prefill: { fullName: '', email: '', phone: '' },
					opportunities: []
				}
			});
		});
		assert.equal(await page.locator('#interest-form').count(), 0);
		assert.equal(await page.locator('#interest-submission-form').count(), 0);
		assert.equal(
			await page.locator('a[href="#interest-form"]').count(),
			0,
			'Expected no #interest-form jump links when opportunities list is empty'
		);
		assert.equal(
			await page
				.locator('section[aria-labelledby="opportunities-heading"] a[href="mailto:hi@3fp.org"]')
				.count(),
			1,
			'Expected exactly one hi@3fp.org fallback CTA inside the opportunities empty state'
		);
		assert.equal(
			await page
				.locator('section[aria-labelledby="opportunities-heading"] a[href="/volunteer"]')
				.count(),
			1,
			'Expected a /volunteer path inside the unified empty state'
		);
	} finally {
		await context.close();
	}
});
