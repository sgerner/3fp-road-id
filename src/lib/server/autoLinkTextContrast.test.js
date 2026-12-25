import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

function findCachedChromiumShells() {
	/** @type {string[]} */
	const paths = [];
	const baseDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH || '',
		join(homedir(), '.cache/ms-playwright'),
		'/opt/ms-playwright'
	].filter(Boolean);
	for (const baseDir of baseDirs) {
		if (!existsSync(baseDir)) continue;
		for (const entry of readdirSync(baseDir).sort().reverse()) {
			if (entry.startsWith('chromium_headless_shell-')) {
				paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
			} else if (entry.startsWith('chromium-')) {
				paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
				paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
			}
		}
	}
	return paths;
}

async function launchTestChromium() {
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		return await chromium.launch({ headless: true, args });
	} catch {
		const executablePath = [
			...findCachedChromiumShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/chromium'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args });
	}
}

async function loadCompiledServerComponent(relativePath) {
	const fullPath = resolve(ROOT_DIR, relativePath);
	const source = readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});
	const code = compiled.js.code.replace(
		/from '((?:svelte|#lib)\/[^']+)'/g,
		(_, specifier) => `from '${import.meta.resolve(specifier)}'`
	);
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	const mod = await import(dataUrl);
	return mod.default;
}

function findAnchors(node, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && node.name === 'a') {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findAnchors(child, acc);
		}
	}
	return acc;
}

test('AutoLinkText defaults anchors to linkified-url and preserves explicit linkClass verbatim', async () => {
	const source = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/ui/AutoLinkText.svelte'),
		'utf8'
	);
	assert.match(source, /class=\{linkClass \|\| 'linkified-url'\}/);
	assert.doesNotMatch(source, /text-primary-600-300/);
	assert.doesNotMatch(source, /decoration-primary-500\/60/);

	const AutoLinkText = await loadCompiledServerComponent(
		'src/lib/components/ui/AutoLinkText.svelte'
	);

	const omitted = render(AutoLinkText, {
		props: {
			text: 'Visit [Route Map](https://3fp.org/rides) or [Bylaws](/bylaws).'
		}
	});
	const omittedAnchors = findAnchors(parseDocument(omitted.body));
	assert.equal(omittedAnchors.length, 2);
	for (const anchor of omittedAnchors) {
		assert.equal(anchor.attribs.class, 'linkified-url');
	}

	const emptyProp = render(AutoLinkText, {
		props: {
			text: 'See https://3fp.org/volunteer for shift details.',
			linkClass: ''
		}
	});
	const emptyAnchors = findAnchors(parseDocument(emptyProp.body));
	assert.equal(emptyAnchors.length, 1);
	assert.equal(emptyAnchors[0].attribs.class, 'linkified-url');

	const customProp = render(AutoLinkText, {
		props: {
			text: 'See [Membership](https://3fp.org/join) for tiers.',
			linkClass: 'custom-inline-link underline'
		}
	});
	const customAnchors = findAnchors(parseDocument(customProp.body));
	assert.equal(customAnchors.length, 1);
	assert.equal(customAnchors[0].attribs.class, 'custom-inline-link underline');
});

test('AutoLinkText default anchors reach >=4.5:1 WCAG 2.1 contrast across colored, dark, and light surfaces in light and dark modes', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-autolink-contrast-test-'));
	/** @type {Record<string, string>} */
	const clientVirtuals = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/groups/tempe-bicycle-action-group'),
				params: { slug: 'tempe-bicycle-action-group' },
				data: {}
			};
		`,
		'$app/env': `export const browser = true; export const dev = false; export const building = false;`,
		'$app/environment': `export const browser = true; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
			export const replaceState = () => {};
		`,
		'virtual:AutoLinkContrastHarness.svelte': `
			<script>
				import '/src/app.css';
				import GroupPage from '/src/routes/groups/[slug]/+page.svelte';
				import AutoLinkText from '/src/lib/components/ui/AutoLinkText.svelte';

				let { groupData } = $props();
			</script>

			<div class="app-shell">
				<main>
					<section id="group-page-fixture">
						<GroupPage data={groupData} />
					</section>

					<section id="light-surface-fixture" class="bg-surface-50 text-surface-950 p-6 space-y-3">
						<p id="light-default-copy" class="text-sm font-medium">
							<AutoLinkText
								text="View the [Tempe Bike Map](https://biketempe.org/map) or read [Bylaws](/bylaws) before rolling."
							/>
						</p>
						<p id="custom-link-copy" class="text-sm font-medium">
							<AutoLinkText
								text="Custom override link at [Membership Portal](https://biketempe.org/membership)."
								linkClass="custom-override-link font-bold text-secondary-700 underline"
							/>
						</p>
					</section>
				</main>
			</div>
		`,
		'virtual:autolink-contrast-entry': `
			import { mount } from 'svelte';
			import Harness from 'virtual:AutoLinkContrastHarness.svelte';
			mount(Harness, {
				target: document.getElementById('app'),
				props: window.__AUTOLINK_CONTRAST_DATA
			});
			window.__AUTOLINK_CONTRAST_MOUNTED = true;
		`
	};

	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
			},
			plugins: [
				{
					name: 'autolink-contrast-virtuals',
					resolveId(id) {
						return id in clientVirtuals ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in clientVirtuals
							? clientVirtuals[id.slice(1)]
							: null;
					}
				},
				tailwindcss(),
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:autolink-contrast-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'autolink-contrast.js',
						assetFileNames: 'autolink-contrast.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk');
		const cssAsset = outputs.find(
			(item) =>
				item.type === 'asset' && typeof item.fileName === 'string' && item.fileName.endsWith('.css')
		);
		assert.ok(jsChunk, 'Expected compiled JS chunk');
		assert.ok(cssAsset && cssAsset.type === 'asset', 'Expected compiled CSS asset');

		const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
		const futureEnd = new Date(
			Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000
		).toISOString();

		const harnessData = {
			groupData: {
				group: {
					id: 'group-tempe-1',
					slug: 'tempe-bicycle-action-group',
					microsite_slug: 'biketempe',
					name: 'Tempe Bicycle Action Group',
					tagline: 'Advocating for safe, everyday cycling in Tempe.',
					description:
						'Community rides and street safety campaigns. See our route archive at https://biketempe.org/routes for weekly GPX tracks.',
					city: 'Tempe',
					state_region: 'AZ',
					country: 'US',
					zip_code: '85281',
					specific_meeting_point_address:
						'Tempe Beach Park (map at https://biketempe.org/meeting-point)',
					service_area_description:
						'Tempe and East Valley corridors listed at https://biketempe.org/corridors',
					website_url: 'https://biketempe.org',
					public_contact_email: 'hello@biketempe.org',
					public_phone_number: '',
					preferred_contact_method_instructions:
						'Message organizers via https://biketempe.org/contact before Tuesday rides.',
					how_to_join_instructions:
						'Review rider guidelines at https://biketempe.org/guidelines and roll up.',
					membership_info: 'Support local advocacy at https://biketempe.org/support.',
					activity_frequency: 'Weekly',
					typical_activity_day_time: 'Tuesdays at 6:30 PM',
					preferred_cta_kind: 'auto',
					preferred_cta_label: '',
					preferred_cta_url: '',
					logo_url: '',
					cover_photo_url: '',
					social_links: {},
					is_published: true
				},
				selected: {
					group_type_ids: [],
					audience_focus_ids: [],
					riding_discipline_ids: [],
					skill_level_ids: []
				},
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				rides: [
					{
						slug: 'tempe-canal-social-ride',
						title: 'Tempe Canal Social Ride',
						summary:
							'Easy-paced canal loop; route map at https://ridewithgps.com/routes/tempe-canal-loop.',
						nextOccurrenceStart: futureStart,
						startLocationName: 'Tempe Beach Park — https://maps.example.org/tempe-beach-park',
						startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ'
					}
				],
				volunteer_events: [
					{
						slug: 'spring-bike-valet',
						title: 'Spring Bike Valet',
						summary: 'Help park bikes downtown; shift guide at https://biketempe.org/valet-guide.',
						event_start: futureStart,
						event_end: futureEnd,
						location_name: 'Mill Ave Courtyard — https://maps.example.org/mill-ave-courtyard',
						location_address: '400 S Mill Ave, Tempe, AZ',
						can_manage: false
					}
				],
				news_posts: [],
				assets: [],
				membershipProgram: null,
				donation_account: null,
				is_owner: false,
				is_admin: false,
				can_edit: false,
				current_user: null
			}
		};

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(
					`<!doctype html><html data-theme="3fp"><head><link rel="stylesheet" href="/autolink-contrast.css" /><style>*, *::before, *::after { transition: none !important; animation: none !important; }</style></head><body><div id="app"></div><script>window.__AUTOLINK_CONTRAST_DATA = ${JSON.stringify(harnessData)};</script><script type="module" src="/autolink-contrast.js"></script></body></html>`
				);
				return;
			}
			if (url.pathname === '/autolink-contrast.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/autolink-contrast.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(cssAsset.source);
				return;
			}
			if (url.pathname.startsWith('/api/')) {
				res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ posts: [] }));
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise((resolvePromise) => {
			server?.listen(0, '127.0.0.1', () => resolvePromise(undefined));
		});
		const address = server.address();
		const port = typeof address === 'object' && address ? address.port : 0;

		const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Reflect.get(window, '__AUTOLINK_CONTRAST_MOUNTED') === true);
		await page.waitForSelector('section[aria-labelledby="group-rides-heading"] a.linkified-url');
		await page.waitForSelector(
			'section[aria-labelledby="group-volunteer-heading"] a.linkified-url'
		);

		/**
		 * @param {string} selector
		 */
		async function inspectAnchor(selector) {
			const locator = page.locator(selector).first();
			const rest = await locator.evaluate((el) => {
				const canvas = document.createElement('canvas');
				canvas.width = 1;
				canvas.height = 1;
				const ctx = canvas.getContext('2d', { willReadFrequently: true });
				if (!ctx) throw new Error('Could not acquire 2d canvas context');

				const toRgba = (cssColor) => {
					ctx.clearRect(0, 0, 1, 1);
					ctx.fillStyle = 'rgba(0, 0, 0, 0)';
					ctx.fillStyle = cssColor;
					ctx.fillRect(0, 0, 1, 1);
					const data = ctx.getImageData(0, 0, 1, 1).data;
					return [data[0], data[1], data[2], data[3] / 255];
				};

				const compositeOver = (fg, bg) => {
					const a = fg[3];
					return [
						fg[0] * a + bg[0] * (1 - a),
						fg[1] * a + bg[1] * (1 - a),
						fg[2] * a + bg[2] * (1 - a),
						1
					];
				};

				const linearize = (channel) => {
					const s = channel / 255;
					return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				};

				const contrastRatio = (fg, bg) => {
					const lumFg =
						0.2126 * linearize(fg[0]) + 0.7152 * linearize(fg[1]) + 0.0722 * linearize(fg[2]);
					const lumBg =
						0.2126 * linearize(bg[0]) + 0.7152 * linearize(bg[1]) + 0.0722 * linearize(bg[2]);
					const lighter = Math.max(lumFg, lumBg);
					const darker = Math.min(lumFg, lumBg);
					return (lighter + 0.05) / (darker + 0.05);
				};

				const effectiveBackgroundColor = (node) => {
					let current = node;
					while (current) {
						const bg = getComputedStyle(current).backgroundColor;
						if (bg && bg !== 'transparent' && toRgba(bg)[3] > 0.01) {
							return bg;
						}
						current = current.parentElement;
					}
					return getComputedStyle(document.documentElement).backgroundColor;
				};

				const style = getComputedStyle(el);
				const afterStyle = getComputedStyle(el, '::after');
				const bgColor = effectiveBackgroundColor(el);
				const bgRgba = toRgba(bgColor);
				const fgRgba = compositeOver(toRgba(style.color), bgRgba);

				return {
					className: el.getAttribute('class') || '',
					hasLinkifiedClass: el.classList.contains('linkified-url'),
					target: el.getAttribute('target'),
					color: style.color,
					parentColor: el.parentElement ? getComputedStyle(el.parentElement).color : '',
					backgroundColor: bgColor,
					contrastRatio: contrastRatio(fgRgba, bgRgba),
					line: style.textDecorationLine,
					thickness: style.textDecorationThickness,
					offset: style.textUnderlineOffset,
					overflowWrap: style.overflowWrap,
					afterContent: afterStyle.content
				};
			});

			await locator.hover();
			const hover = await locator.evaluate((el) => {
				const style = getComputedStyle(el);
				return {
					line: style.textDecorationLine,
					thickness: style.textDecorationThickness
				};
			});

			await locator.focus();
			const focus = await locator.evaluate((el) => {
				const style = getComputedStyle(el);
				return {
					line: style.textDecorationLine,
					thickness: style.textDecorationThickness
				};
			});

			return { rest, hover, focus };
		}

		const defaultSurfaceChecks = [
			{
				label: 'Upcoming Rides summary (bg-primary-500 yellow)',
				selector:
					'section[aria-labelledby="group-rides-heading"] a.linkified-url[href*="ridewithgps.com"]',
				external: true
			},
			{
				label: 'Upcoming Rides meeting location (bg-primary-500 yellow)',
				selector:
					'section[aria-labelledby="group-rides-heading"] a.linkified-url[href*="tempe-beach-park"]',
				external: true
			},
			{
				label: 'Volunteer Opportunities summary (bg-tertiary-500 magenta)',
				selector:
					'section[aria-labelledby="group-volunteer-heading"] a.linkified-url[href*="valet-guide"]',
				external: true
			},
			{
				label: 'Volunteer Opportunities location (bg-tertiary-500 magenta)',
				selector:
					'section[aria-labelledby="group-volunteer-heading"] a.linkified-url[href*="mill-ave-courtyard"]',
				external: true
			},
			{
				label: 'About panel description (bg-surface-950 dark)',
				selector:
					'section[aria-labelledby="about-heading"] a.linkified-url[href*="biketempe.org/routes"]',
				external: true
			},
			{
				label: 'Details & Location panel (bg-secondary-500 purple)',
				selector:
					'aside[aria-label="Details and location"] a.linkified-url[href*="biketempe.org/meeting-point"]',
				external: true
			},
			{
				label: 'Light surface external link (bg-surface-50)',
				selector: '#light-default-copy a.linkified-url[href*="biketempe.org/map"]',
				external: true
			},
			{
				label: 'Light surface internal link (bg-surface-50)',
				selector: '#light-default-copy a.linkified-url[href="/bylaws"]',
				external: false
			}
		];

		for (const theme of ['light', 'dark']) {
			await page.mouse.move(0, 0);
			await page.evaluate(async (mode) => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
				document.documentElement.classList.toggle('dark', mode === 'dark');
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			}, theme);

			for (const check of defaultSurfaceChecks) {
				const metrics = await inspectAnchor(check.selector);
				assert.equal(
					metrics.rest.hasLinkifiedClass,
					true,
					`${check.label} should have .linkified-url in ${theme} mode`
				);
				assert.equal(
					metrics.rest.color,
					metrics.rest.parentColor,
					`${check.label} should inherit parent ink via currentColor in ${theme} mode`
				);
				assert.ok(
					metrics.rest.contrastRatio >= 4.5,
					`${check.label} contrast should be >= 4.5 in ${theme} mode, got ${metrics.rest.contrastRatio.toFixed(2)} (${metrics.rest.color} on ${metrics.rest.backgroundColor})`
				);
				assert.equal(metrics.rest.line, 'underline', `${check.label} should underline in ${theme}`);
				assert.equal(metrics.rest.thickness, '2px', `${check.label} rest thickness should be 2px`);
				assert.equal(metrics.rest.offset, '3px', `${check.label} underline offset should be 3px`);
				assert.equal(metrics.rest.overflowWrap, 'anywhere');
				assert.equal(metrics.hover.line, 'underline');
				assert.equal(
					metrics.hover.thickness,
					'3px',
					`${check.label} hover thickness should be 3px`
				);
				assert.equal(metrics.focus.line, 'underline');
				assert.equal(
					metrics.focus.thickness,
					'3px',
					`${check.label} focus thickness should be 3px`
				);
				if (check.external) {
					assert.match(metrics.rest.afterContent, /\u2197/);
				} else {
					assert.doesNotMatch(metrics.rest.afterContent, /\u2197/);
				}
			}

			// Verify explicit linkClass override applies verbatim without linkified-url interference
			const customAnchor = await page.locator('#custom-link-copy a').evaluate((el) => ({
				className: el.getAttribute('class') || '',
				hasLinkifiedClass: el.classList.contains('linkified-url')
			}));
			assert.equal(
				customAnchor.className,
				'custom-override-link font-bold text-secondary-700 underline'
			);
			assert.equal(customAnchor.hasLinkifiedClass, false);

			const screenshotDir = process.env.AUTOLINK_CONTRAST_SCREENSHOT_DIR;
			if (screenshotDir) {
				mkdirSync(screenshotDir, { recursive: true });
				await page.mouse.move(0, 0);
				await page.evaluate(() => {
					if (document.activeElement instanceof HTMLElement) {
						document.activeElement.blur();
					}
					window.scrollTo(0, 0);
				});
				await page.screenshot({
					path: join(screenshotDir, `autolink-contrast-${theme}.png`),
					fullPage: true
				});
			}
		}
	} finally {
		if (server) {
			server.closeAllConnections?.();
			await new Promise((resolvePromise) => server?.close(resolvePromise));
		}
		await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});
