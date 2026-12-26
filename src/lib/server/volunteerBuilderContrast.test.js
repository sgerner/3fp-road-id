import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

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
			join(homedir(), '.cache/ms-playwright'),
			'/opt/ms-playwright'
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
			t.skip('No Chromium or Chrome executable available for Playwright contrast test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

function buildSampleVolunteerNewData(authenticated = true) {
	return {
		currentUser: authenticated ? { id: 'organizer-1', email: 'organizer@3fp.org' } : null,
		eventTypes: [
			{
				slug: 'ride',
				event_type: 'Community Ride',
				description: 'Group ride support and course marshals.'
			}
		],
		hostGroups: [],
		ownerGroupIds: []
	};
}

function buildSampleVolunteerEditData() {
	return {
		currentUser: { id: 'organizer-1', email: 'organizer@3fp.org' },
		eventTypes: [
			{
				slug: 'ride',
				event_type: 'Community Ride',
				description: 'Group ride support and course marshals.'
			}
		],
		hostGroups: [],
		ownerGroupIds: [],
		event: {
			id: 'evt-1',
			slug: 'tempe-bike-valet',
			title: 'Tempe Bike Valet',
			summary: 'Secure bicycle parking for downtown riders.',
			description: 'Help check in bikes and greet attendees.',
			status: 'published',
			event_type_slug: 'ride',
			timezone: 'America/Phoenix',
			event_start: '2026-12-15T16:00:00.000Z',
			event_end: '2026-12-15T20:00:00.000Z',
			location_name: 'Tempe Beach Park',
			location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
			contact_email: 'volunteer@3fp.org',
			contact_phone: '480-555-0199',
			max_volunteers: 20,
			require_signup_approval: false,
			waitlist_enabled: true
		},
		opportunities: [],
		customQuestions: [],
		eventEmails: []
	};
}

function buildSampleFormProps() {
	return {
		mode: 'edit',
		id: 'manual-builder',
		eventDetails: {
			title: 'Tempe Bike Valet',
			summary: 'Secure bicycle parking for downtown riders.',
			description: 'Help check in bikes and greet attendees.',
			status: 'published',
			eventTypeSlug: 'ride',
			timezone: 'America/Phoenix',
			eventStart: '2026-12-15T09:00',
			eventEnd: '2026-12-15T13:00',
			locationName: 'Tempe Beach Park',
			locationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
			contactEmail: 'volunteer@3fp.org',
			contactPhone: '480-555-0199',
			maxVolunteers: '20',
			requireSignupApproval: false,
			waitlistEnabled: true
		},
		eventTypeOptions: [
			{
				value: 'ride',
				label: 'Community Ride',
				description: 'Group ride support and course marshals.'
			}
		],
		timezoneOptions: ['America/Phoenix'],
		opportunityTypeOptions: [{ value: 'coordination', label: 'Coordination' }],
		fieldTypeOptions: [{ value: 'text', label: 'Short text' }],
		emailTypeOptions: [{ value: 'reminder', label: 'Reminder' }],
		opportunities: [],
		customQuestions: [],
		eventEmails: [],
		saving: true,
		saveIntent: 'publish',
		persistedStatus: 'published',
		isDirty: true
	};
}

function buildSampleCommunicationsProps() {
	return {
		showCustomQuestionsSection: false,
		showScheduledEmailsSection: false,
		showSectionHeaders: false,
		showHostNotifications: false,
		showSentHistory: false,
		showImmediateEmailOption: true,
		showAiComposer: false,
		eventDetails: {
			title: 'Tempe Bike Valet',
			timezone: 'America/Phoenix',
			eventStart: '2026-12-15T09:00',
			eventEnd: '2026-12-15T13:00',
			locationName: 'Tempe Beach Park',
			locationAddress: '80 W Rio Salado Pkwy, Tempe, AZ'
		},
		opportunities: [],
		eventEmails: [],
		volunteerCounts: {
			approved: 8,
			checkedIn: 2,
			pending: 1,
			waitlisted: 0,
			declined: 0
		}
	};
}

before(async () => {
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/volunteer/new');
				},
				get params() {
					return globalThis.__PAGE_PARAMS || {};
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				error: null
			};
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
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
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'virtual:VolunteerContrastHost.svelte': `
			<script>
				import { setAssistantContext } from '#lib/ai/assistantContext.svelte.js';
				import VolunteerNewPage from '/src/routes/volunteer/new/+page.svelte';
				import VolunteerEditPage from '/src/routes/volunteer/[slug]/edit/+page.svelte';
				import VolunteerEventForm from '/src/lib/components/volunteer/VolunteerEventForm.svelte';
				import CommunicationsStep from '/src/lib/components/volunteer/CommunicationsStep.svelte';
				import HostNotificationSettings from '/src/lib/components/volunteer/HostNotificationSettings.svelte';

				let { view, props = {} } = $props();
				setAssistantContext();
			</script>

			<div class="app-shell bg-surface-50-950 text-surface-950-50 min-h-screen p-4">
				{#if view === 'volunteer-new'}
					<VolunteerNewPage data={props} />
				{:else if view === 'volunteer-edit'}
					<VolunteerEditPage data={props} />
				{:else if view === 'volunteer-form'}
					<div class="mx-auto max-w-5xl">
						<button id="focus-anchor" type="button" class="btn preset-tonal-surface mb-4">
							Focus anchor
						</button>
						<VolunteerEventForm {...props} />
					</div>
				{:else if view === 'communications-step'}
					<div class="mx-auto max-w-5xl">
						<CommunicationsStep {...props} />
					</div>
				{:else if view === 'host-notification-settings'}
					<div class="mx-auto max-w-3xl">
						<HostNotificationSettings {...props} />
					</div>
				{/if}
			</div>
		`,
		'virtual:volunteer-contrast-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import Host from 'virtual:VolunteerContrastHost.svelte';

			let activeInstance = null;

			globalThis.__renderVolunteerView = async ({ view, colorMode, props, pathname }) => {
				const target = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				target.innerHTML = '';

				const rootEl = document.documentElement;
				rootEl.setAttribute('data-theme', '3fp');
				rootEl.classList.toggle('dark', colorMode === 'dark');
				rootEl.style.colorScheme = colorMode;

				globalThis.__ROUTE_HREF = new URL(pathname || '/volunteer/new', window.location.origin).href;
				globalThis.__PAGE_DATA = props || {};

				flushSync(() => {
					activeInstance = mount(Host, {
						target,
						props: { view, props }
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__VOLUNTEER_CONTRAST_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'volunteer-contrast-virtuals',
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
				input: 'virtual:volunteer-contrast-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const rawBuild = /** @type {any} */ (buildResult);
	const outputs = Array.isArray(rawBuild) ? rawBuild[0].output : rawBuild.output;
	const jsChunk = outputs.find(
		(/** @type {any} */ item) => item.type === 'chunk' && item.fileName === 'harness.js'
	);
	const cssAsset = outputs.find(
		(/** @type {any} */ item) => item.type === 'asset' && item.fileName.endsWith('.css')
	);
	assert.ok(jsChunk, 'Expected compiled harness.js chunk');
	assert.ok(cssAsset, 'Expected compiled harness.css asset');

	const htmlShell = `<!doctype html>
<html lang="en" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/harness.css" />
	<style>*, *::before, *::after { transition-duration: 0s !important; animation-duration: 0s !important; }</style>
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/harness.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (reqUrl.pathname === '/harness.js') {
			res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (reqUrl.pathname === '/harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(cssAsset.source);
			return;
		}
		if (reqUrl.pathname.startsWith('/api/')) {
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ ok: true, results: [] }));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(htmlShell);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		close: () => new Promise((resolveClose) => server.close(() => resolveClose()))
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

/**
 * Installs in-page WCAG 2.1 color parsing and contrast helpers.
 * @param {import('playwright').Page} page
 */
async function installContrastHelpers(page) {
	await page.evaluate(() => {
		if (globalThis.__volunteerWcagInstalled) return;

		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true });

		function clamp01(v) {
			return Math.min(1, Math.max(0, v));
		}

		function linearToSrgb(c) {
			const cl = clamp01(c);
			return cl <= 0.0031308 ? 12.92 * cl : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
		}

		function srgbToLinear(c) {
			const cl = clamp01(c);
			return cl <= 0.04045 ? cl / 12.92 : Math.pow((cl + 0.055) / 1.055, 2.4);
		}

		function oklabToSrgb(L, a, b) {
			const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
			const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
			const s_ = L - 0.0894841775 * a - 1.291485548 * b;

			const l = l_ * l_ * l_;
			const m = m_ * m_ * m_;
			const s = s_ * s_ * s_;

			const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
			const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
			const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

			return {
				r: linearToSrgb(rLin),
				g: linearToSrgb(gLin),
				b: linearToSrgb(bLin)
			};
		}

		function parseAlphaToken(raw) {
			if (raw === undefined || raw === null || raw === '') return 1;
			const trimmed = String(raw).trim();
			if (trimmed === 'none') return 0;
			if (trimmed.endsWith('%')) return clamp01(parseFloat(trimmed) / 100);
			const num = parseFloat(trimmed);
			return Number.isFinite(num) ? clamp01(num) : 1;
		}

		function parseCssColor(str) {
			if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') {
				return { r: 0, g: 0, b: 0, a: 0 };
			}
			const s = String(str).trim();

			const rgbMatch = s.match(/^rgba?\(([^)]+)\)$/i);
			if (rgbMatch) {
				const [channelsPart, alphaPart] = rgbMatch[1].split('/');
				const parts = channelsPart
					.trim()
					.split(/[\s,]+/)
					.filter(Boolean);
				if (parts.length >= 3) {
					const parseChan = (tok) =>
						tok.endsWith('%') ? clamp01(parseFloat(tok) / 100) : clamp01(parseFloat(tok) / 255);
					const a =
						alphaPart !== undefined
							? parseAlphaToken(alphaPart)
							: parts[3] !== undefined
								? parseAlphaToken(parts[3])
								: 1;
					return {
						r: parseChan(parts[0]),
						g: parseChan(parts[1]),
						b: parseChan(parts[2]),
						a
					};
				}
			}

			const oklchMatch = s.match(/^oklch\(([^)]+)\)$/i);
			if (oklchMatch) {
				const [channelsPart, alphaPart] = oklchMatch[1].split('/');
				const [lTok, cTok, hTok] = channelsPart.trim().split(/\s+/);
				const L = lTok.endsWith('%') ? parseFloat(lTok) / 100 : parseFloat(lTok);
				const C = cTok === 'none' ? 0 : parseFloat(cTok);
				let H = 0;
				if (hTok && hTok !== 'none') {
					if (hTok.endsWith('rad')) H = (parseFloat(hTok) * 180) / Math.PI;
					else if (hTok.endsWith('turn')) H = parseFloat(hTok) * 360;
					else H = parseFloat(hTok);
				}
				const rad = (H * Math.PI) / 180;
				const { r, g, b } = oklabToSrgb(L, C * Math.cos(rad), C * Math.sin(rad));
				return { r, g, b, a: parseAlphaToken(alphaPart) };
			}

			const oklabMatch = s.match(/^oklab\(([^)]+)\)$/i);
			if (oklabMatch) {
				const [channelsPart, alphaPart] = oklabMatch[1].split('/');
				const [lTok, aTok, bTok] = channelsPart.trim().split(/\s+/);
				const L = lTok.endsWith('%') ? parseFloat(lTok) / 100 : parseFloat(lTok);
				const aVal = aTok === 'none' ? 0 : parseFloat(aTok);
				const bVal = bTok === 'none' ? 0 : parseFloat(bTok);
				const { r, g, b } = oklabToSrgb(L, aVal, bVal);
				return { r, g, b, a: parseAlphaToken(alphaPart) };
			}

			const colorSrgbMatch = s.match(/^color\(srgb\s+([^)]+)\)$/i);
			if (colorSrgbMatch) {
				const [channelsPart, alphaPart] = colorSrgbMatch[1].split('/');
				const [rTok, gTok, bTok] = channelsPart.trim().split(/\s+/);
				return {
					r: rTok === 'none' ? 0 : clamp01(parseFloat(rTok)),
					g: gTok === 'none' ? 0 : clamp01(parseFloat(gTok)),
					b: bTok === 'none' ? 0 : clamp01(parseFloat(bTok)),
					a: parseAlphaToken(alphaPart)
				};
			}

			if (ctx) {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = 'rgba(0,0,0,0)';
				ctx.fillStyle = s;
				ctx.fillRect(0, 0, 1, 1);
				const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
				return { r: r / 255, g: g / 255, b: b / 255, a: a / 255 };
			}
			return { r: 0, g: 0, b: 0, a: 0 };
		}

		function blendOver(fg, bg) {
			const a = fg.a + bg.a * (1 - fg.a);
			if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
			return {
				r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
				g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
				b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
				a
			};
		}

		function resolveBackdropAt(startEl) {
			const chain = [];
			let cur = startEl;
			while (cur && cur instanceof Element) {
				const bg = parseCssColor(getComputedStyle(cur).backgroundColor);
				if (bg.a > 0) {
					chain.push(bg);
					if (bg.a >= 0.999) break;
				}
				cur = cur.parentElement;
			}
			const rootScheme = getComputedStyle(document.documentElement).colorScheme || '';
			const canvasBase = rootScheme.includes('dark')
				? { r: 9 / 255, g: 9 / 255, b: 11 / 255, a: 1 }
				: { r: 1, g: 1, b: 1, a: 1 };

			let acc = canvasBase;
			for (let i = chain.length - 1; i >= 0; i -= 1) {
				acc = blendOver(chain[i], acc);
			}
			return acc;
		}

		function relativeLuminance(rgb) {
			return (
				0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b)
			);
		}

		function contrastRatio(c1, c2) {
			const l1 = relativeLuminance(c1);
			const l2 = relativeLuminance(c2);
			const lighter = Math.max(l1, l2);
			const darker = Math.min(l1, l2);
			return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
		}

		function isYellowAccent(rgb) {
			return rgb.r > 0.85 && rgb.g > 0.85 && rgb.b < 0.6 && rgb.r - rgb.b > 0.3;
		}

		function measureElement(el) {
			const cs = getComputedStyle(el);
			const outerBg = resolveBackdropAt(el.parentElement);
			const ownBg = parseCssColor(cs.backgroundColor);
			const fill = blendOver(ownBg, outerBg);
			const fg = blendOver(parseCssColor(cs.color), fill);
			const border = blendOver(parseCssColor(cs.borderTopColor), outerBg);
			const outline = blendOver(parseCssColor(cs.outlineColor), fill);
			return {
				fgContrast: contrastRatio(fg, fill),
				borderContrast: contrastRatio(border, outerBg),
				outlineContrast: contrastRatio(outline, fill),
				outlineStyle: cs.outlineStyle,
				outlineWidth: parseFloat(cs.outlineWidth || '0'),
				borderColorCss: cs.borderTopColor,
				colorCss: cs.color,
				outlineColorCss: cs.outlineColor,
				fgIsYellow: isYellowAccent(fg),
				outlineIsYellow: isYellowAccent(outline)
			};
		}

		globalThis.__volunteerWcag = {
			measureElement
		};
		globalThis.__volunteerWcagInstalled = true;
	});
}

test('volunteer builder and editor headers, accordion focus rings, spinner, and communications tokens meet WCAG 2.1 AA contrast in light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
	await page.waitForFunction(() => /** @type {any} */ (window).__VOLUNTEER_CONTRAST_READY === true);
	await installContrastHelpers(page);

	for (const colorMode of /** @type {const} */ (['light', 'dark'])) {
		// 1. /volunteer/new authenticated header card and eyebrow
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'volunteer-new',
					colorMode: mode,
					props,
					pathname: '/volunteer/new'
				});
			},
			{ mode: colorMode, props: buildSampleVolunteerNewData(true) }
		);

		const newHeaderMetrics = await page.evaluate(() => {
			const header = document.querySelector('header');
			const eyebrow = header?.querySelector('p');
			if (!header || !eyebrow) return null;
			return {
				header: globalThis.__volunteerWcag.measureElement(header),
				eyebrow: globalThis.__volunteerWcag.measureElement(eyebrow),
				eyebrowText: (eyebrow.textContent || '').trim(),
				headerClassName: header.className
			};
		});

		assert.ok(newHeaderMetrics, `Expected /volunteer/new header in ${colorMode} mode`);
		assert.equal(newHeaderMetrics.eyebrowText, 'Volunteer Event Builder');
		assert.ok(
			newHeaderMetrics.eyebrow.fgContrast >= 4.5,
			`/volunteer/new (${colorMode}) eyebrow contrast ${newHeaderMetrics.eyebrow.fgContrast}:1 must be >= 4.5:1`
		);
		assert.match(
			newHeaderMetrics.headerClassName,
			/\bborder-surface-300-700\b/,
			'/volunteer/new header card must use border-surface-300-700'
		);
		assert.doesNotMatch(
			newHeaderMetrics.headerClassName,
			/\bpreset-outlined-primary-500\b/,
			'/volunteer/new header card must not use preset-outlined-primary-500'
		);
		if (colorMode === 'dark') {
			assert.equal(
				newHeaderMetrics.eyebrow.fgIsYellow,
				true,
				'/volunteer/new dark-mode eyebrow must preserve brand yellow accent'
			);
		}

		// 1b. /volunteer/new signed-out explicitly dark banner keeps yellow eyebrow
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'volunteer-new',
					colorMode: mode,
					props,
					pathname: '/volunteer/new'
				});
			},
			{ mode: colorMode, props: buildSampleVolunteerNewData(false) }
		);

		const signedOutMetrics = await page.evaluate(() => {
			const eyebrow = document.querySelector('section.bg-surface-950 p');
			return eyebrow ? globalThis.__volunteerWcag.measureElement(eyebrow) : null;
		});
		assert.ok(signedOutMetrics, `Expected signed-out dark banner eyebrow in ${colorMode} mode`);
		assert.ok(
			signedOutMetrics.fgContrast >= 4.5,
			`/volunteer/new signed-out (${colorMode}) eyebrow contrast ${signedOutMetrics.fgContrast}:1 must be >= 4.5:1`
		);
		assert.equal(
			signedOutMetrics.fgIsYellow,
			true,
			`/volunteer/new signed-out (${colorMode}) dark banner must preserve primary-500 yellow`
		);

		// 2. /volunteer/[slug]/edit header card and eyebrow
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'volunteer-edit',
					colorMode: mode,
					props,
					pathname: '/volunteer/tempe-bike-valet/edit'
				});
			},
			{ mode: colorMode, props: buildSampleVolunteerEditData() }
		);

		const editHeaderMetrics = await page.evaluate(() => {
			const header = document.querySelector('header');
			const eyebrow = header?.querySelector('p');
			if (!header || !eyebrow) return null;
			return {
				header: globalThis.__volunteerWcag.measureElement(header),
				eyebrow: globalThis.__volunteerWcag.measureElement(eyebrow),
				eyebrowText: (eyebrow.textContent || '').trim()
			};
		});

		assert.ok(editHeaderMetrics, `Expected /volunteer/[slug]/edit header in ${colorMode} mode`);
		assert.equal(editHeaderMetrics.eyebrowText, 'Volunteer Event Editor');
		assert.ok(
			editHeaderMetrics.eyebrow.fgContrast >= 4.5,
			`/volunteer/[slug]/edit (${colorMode}) eyebrow contrast ${editHeaderMetrics.eyebrow.fgContrast}:1 must be >= 4.5:1`
		);
		assert.equal(
			newHeaderMetrics.header.borderColorCss,
			editHeaderMetrics.header.borderColorCss,
			`/volunteer/new (${colorMode}) header border must match /volunteer/[slug]/edit`
		);
		if (colorMode === 'dark') {
			assert.equal(
				editHeaderMetrics.eyebrow.fgIsYellow,
				true,
				'/volunteer/[slug]/edit dark-mode eyebrow must preserve brand yellow accent'
			);
		}

		// 3. VolunteerEventForm: four accordion <summary> focus-visible outlines + save spinner
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'volunteer-form',
					colorMode: mode,
					props,
					pathname: '/volunteer/tempe-bike-valet/edit'
				});
			},
			{ mode: colorMode, props: buildSampleFormProps() }
		);

		const summaryIds = [
			'section-capacity-rules',
			'section-roles-shifts',
			'section-signup-questions',
			'section-scheduled-reminders'
		];

		for (const sectionId of summaryIds) {
			const summaryLocator = page.locator(`#${sectionId} > summary`);
			await summaryLocator.focus();
			// Trigger keyboard modality so :focus-visible matches consistently
			await page.keyboard.press('Shift');
			const focusMetrics = await summaryLocator.evaluate((el) => {
				const matchesFocusVisible = el.matches(':focus-visible');
				return {
					matchesFocusVisible,
					...globalThis.__volunteerWcag.measureElement(el)
				};
			});

			assert.equal(
				focusMetrics.matchesFocusVisible,
				true,
				`#${sectionId} summary (${colorMode}) should match :focus-visible`
			);
			assert.ok(
				focusMetrics.outlineWidth >= 2,
				`#${sectionId} summary (${colorMode}) outline width ${focusMetrics.outlineWidth}px must be >= 2px`
			);
			assert.ok(
				focusMetrics.outlineContrast >= 3.0,
				`#${sectionId} summary (${colorMode}) focus-visible outline contrast ${focusMetrics.outlineContrast}:1 must be >= 3.0:1`
			);
			if (colorMode === 'dark') {
				assert.equal(
					focusMetrics.outlineIsYellow,
					true,
					`#${sectionId} summary dark-mode focus outline must preserve brand yellow accent`
				);
			}
		}

		// Verify save spinner (IconLoader) in edit mode saving state
		const spinnerMetrics = await page.evaluate(() => {
			const statusParagraph = Array.from(document.querySelectorAll('p')).find((p) =>
				(p.textContent || '').includes('Saving changes')
			);
			const svg = statusParagraph?.querySelector('svg');
			return svg ? globalThis.__volunteerWcag.measureElement(svg) : null;
		});

		assert.ok(spinnerMetrics, `Expected visible save spinner in ${colorMode} mode`);
		assert.ok(
			spinnerMetrics.fgContrast >= 3.0,
			`VolunteerEventForm save spinner (${colorMode}) contrast ${spinnerMetrics.fgContrast}:1 must be >= 3.0:1`
		);
		if (colorMode === 'dark') {
			assert.equal(
				spinnerMetrics.fgIsYellow,
				true,
				'VolunteerEventForm dark-mode save spinner must preserve brand yellow accent'
			);
		}

		// 4. CommunicationsStep: merge tag code token, send icon, and Send timing: Now badge
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'communications-step',
					colorMode: mode,
					props,
					pathname: '/volunteer/tempe-bike-valet/manage'
				});
			},
			{ mode: colorMode, props: buildSampleCommunicationsProps() }
		);

		// Open the first merge tag preview drawer
		const firstPreviewToggle = page.locator('button[aria-label^="Toggle preview for "]').first();
		await firstPreviewToggle.click();
		await page.waitForTimeout(40);
		const previewPanelId = await firstPreviewToggle.getAttribute('aria-controls');
		assert.ok(previewPanelId, `Expected aria-controls on merge tag preview toggle (${colorMode})`);

		const commsMetrics = await page.evaluate((panelId) => {
			const mergeCode = document.getElementById(panelId)?.querySelector('code');
			const heading = Array.from(document.querySelectorAll('h3')).find(
				(h) => (h.textContent || '').trim() === 'Send immediate update'
			);
			const sendIcon = heading?.parentElement?.querySelector('svg');
			const timingBadge = Array.from(document.querySelectorAll('span')).find(
				(s) => s.children.length === 0 && (s.textContent || '').trim() === 'Send timing: Now'
			);
			if (!mergeCode || !sendIcon || !timingBadge) return null;
			return {
				mergeCode: globalThis.__volunteerWcag.measureElement(mergeCode),
				sendIcon: globalThis.__volunteerWcag.measureElement(sendIcon),
				timingBadge: globalThis.__volunteerWcag.measureElement(timingBadge)
			};
		}, previewPanelId);

		assert.ok(
			commsMetrics,
			`Expected merge tag code, send icon, and timing badge in CommunicationsStep (${colorMode})`
		);
		assert.ok(
			commsMetrics.mergeCode.fgContrast >= 4.5,
			`CommunicationsStep merge tag token (${colorMode}) contrast ${commsMetrics.mergeCode.fgContrast}:1 must be >= 4.5:1`
		);
		assert.ok(
			commsMetrics.sendIcon.fgContrast >= 3.0,
			`CommunicationsStep send icon (${colorMode}) contrast ${commsMetrics.sendIcon.fgContrast}:1 must be >= 3.0:1`
		);
		assert.ok(
			commsMetrics.timingBadge.fgContrast >= 4.5,
			`CommunicationsStep Send timing: Now badge (${colorMode}) contrast ${commsMetrics.timingBadge.fgContrast}:1 must be >= 4.5:1`
		);
		if (colorMode === 'dark') {
			assert.equal(
				commsMetrics.mergeCode.fgIsYellow,
				true,
				'CommunicationsStep dark-mode merge tag code must preserve brand yellow accent'
			);
			assert.equal(
				commsMetrics.sendIcon.fgIsYellow,
				true,
				'CommunicationsStep dark-mode send icon must preserve brand yellow accent'
			);
			assert.equal(
				commsMetrics.timingBadge.fgIsYellow,
				true,
				'CommunicationsStep dark-mode Send timing: Now badge must preserve brand yellow accent'
			);
		}

		// 5. VolunteerEventForm in saved state: verify IconCheck contrast beside "All changes saved"
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'volunteer-form',
					colorMode: mode,
					props,
					pathname: '/volunteer/tempe-bike-valet/edit'
				});
			},
			{
				mode: colorMode,
				props: {
					...buildSampleFormProps(),
					saving: false,
					isDirty: false
				}
			}
		);

		const savedCheckMetrics = await page.evaluate(() => {
			const actionBar = document.getElementById('volunteer-form-action-bar');
			const statusParagraph = Array.from(actionBar?.querySelectorAll('p') || []).find((p) =>
				(p.textContent || '').includes('All changes saved')
			);
			const svg = statusParagraph?.querySelector('svg');
			return svg ? globalThis.__volunteerWcag.measureElement(svg) : null;
		});

		assert.ok(savedCheckMetrics, `Expected saved IconCheck in VolunteerEventForm (${colorMode})`);
		assert.ok(
			savedCheckMetrics.fgContrast >= 3.0,
			`VolunteerEventForm saved checkmark (${colorMode}) contrast ${savedCheckMetrics.fgContrast}:1 must be >= 3.0:1`
		);

		// 6. CommunicationsStep with scheduled emails and alternating odd/even sent history rows
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'communications-step',
					colorMode: mode,
					props,
					pathname: '/volunteer/tempe-bike-valet/manage'
				});
			},
			{
				mode: colorMode,
				props: {
					...buildSampleCommunicationsProps(),
					showScheduledEmailsSection: true,
					showSentHistory: true,
					showHostNotifications: false,
					showImmediateEmailOption: false,
					emailTypeOptions: ['reminder', 'thank_you'],
					eventEmails: [
						{
							id: 'sched-1',
							emailType: 'reminder',
							subject: 'Event reminder',
							body: 'See you at Tempe Beach Park!',
							sendOffsetMinutes: 1440,
							requireConfirmation: false,
							lastSentAt: null
						},
						{
							id: 'sent-1',
							emailType: 'reminder',
							subject: 'First sent notice',
							body: '',
							sendOffsetMinutes: 1440,
							lastSentAt: '2026-12-10T16:00:00.000Z'
						},
						{
							id: 'sent-2',
							emailType: 'thank_you',
							subject: 'Second sent notice',
							body: '',
							sendOffsetMinutes: -1440,
							lastSentAt: '2026-12-11T16:00:00.000Z'
						}
					]
				}
			}
		);

		// Expand both odd (1st) and even (2nd) sent history rows
		const historyButtons = page.locator('section:has(h2:text-is("Sent History")) ul > li > button');
		assert.equal(
			await historyButtons.count(),
			2,
			`Expected 2 sent history rows in CommunicationsStep (${colorMode})`
		);
		await historyButtons.nth(0).click();
		await historyButtons.nth(1).click();
		await page.waitForTimeout(40);

		const scheduledAndHistoryMetrics = await page.evaluate(() => {
			const scheduleCard = document.getElementById('email-card-sched-1');
			const scheduleLabel = scheduleCard?.querySelector('h3 span');
			const autoSendHelper = Array.from(scheduleCard?.querySelectorAll('p') || []).find((p) =>
				(p.textContent || '').includes(
					'This email sends automatically relative to the event start.'
				)
			);

			const historyHeading = Array.from(document.querySelectorAll('h2')).find(
				(h) => (h.textContent || '').trim() === 'Sent History'
			);
			const historySection = historyHeading?.closest('section');
			const historyItems = Array.from(historySection?.querySelectorAll('ul > li') || []);
			const rows = historyItems.map((li, index) => {
				const collapsedTimestamp = li.querySelector('button p.text-xs');
				const emptyBodyFallback = Array.from(li.querySelectorAll('p')).find(
					(p) => (p.textContent || '').trim() === 'No body content provided.'
				);
				const expandedTimestamp = Array.from(li.querySelectorAll('div p.text-xs')).find((p) =>
					(p.textContent || '').trim().startsWith('Sent ')
				);
				return {
					rowType: index % 2 === 0 ? 'odd' : 'even',
					collapsedTimestamp: collapsedTimestamp
						? globalThis.__volunteerWcag.measureElement(collapsedTimestamp)
						: null,
					emptyBodyFallback: emptyBodyFallback
						? globalThis.__volunteerWcag.measureElement(emptyBodyFallback)
						: null,
					expandedTimestamp: expandedTimestamp
						? globalThis.__volunteerWcag.measureElement(expandedTimestamp)
						: null
				};
			});

			return {
				scheduleLabel: scheduleLabel
					? globalThis.__volunteerWcag.measureElement(scheduleLabel)
					: null,
				autoSendHelper: autoSendHelper
					? globalThis.__volunteerWcag.measureElement(autoSendHelper)
					: null,
				rows
			};
		});

		assert.ok(
			scheduledAndHistoryMetrics.scheduleLabel,
			`Expected email schedule label in CommunicationsStep (${colorMode})`
		);
		assert.ok(
			scheduledAndHistoryMetrics.scheduleLabel.fgContrast >= 4.5,
			`CommunicationsStep schedule label (${colorMode}) contrast ${scheduledAndHistoryMetrics.scheduleLabel.fgContrast}:1 must be >= 4.5:1`
		);

		assert.ok(
			scheduledAndHistoryMetrics.autoSendHelper,
			`Expected auto-send helper text in CommunicationsStep (${colorMode})`
		);
		assert.ok(
			scheduledAndHistoryMetrics.autoSendHelper.fgContrast >= 4.5,
			`CommunicationsStep auto-send helper (${colorMode}) contrast ${scheduledAndHistoryMetrics.autoSendHelper.fgContrast}:1 must be >= 4.5:1`
		);

		assert.equal(scheduledAndHistoryMetrics.rows.length, 2);
		for (const row of scheduledAndHistoryMetrics.rows) {
			assert.ok(
				row.collapsedTimestamp,
				`Expected collapsed timestamp in ${row.rowType} sent-history row (${colorMode})`
			);
			assert.ok(
				row.collapsedTimestamp.fgContrast >= 4.5,
				`CommunicationsStep ${row.rowType} sent-history collapsed timestamp (${colorMode}) contrast ${row.collapsedTimestamp.fgContrast}:1 must be >= 4.5:1`
			);
			assert.ok(
				row.emptyBodyFallback,
				`Expected empty-body fallback in ${row.rowType} sent-history row (${colorMode})`
			);
			assert.ok(
				row.emptyBodyFallback.fgContrast >= 4.5,
				`CommunicationsStep ${row.rowType} sent-history empty-body fallback (${colorMode}) contrast ${row.emptyBodyFallback.fgContrast}:1 must be >= 4.5:1`
			);
			assert.ok(
				row.expandedTimestamp,
				`Expected expanded timestamp in ${row.rowType} sent-history row (${colorMode})`
			);
			assert.ok(
				row.expandedTimestamp.fgContrast >= 4.5,
				`CommunicationsStep ${row.rowType} sent-history expanded timestamp (${colorMode}) contrast ${row.expandedTimestamp.fgContrast}:1 must be >= 4.5:1`
			);
		}

		// 7. HostNotificationSettings in saving state
		await page.evaluate(
			async ({ mode, props }) => {
				await globalThis.__renderVolunteerView({
					view: 'host-notification-settings',
					colorMode: mode,
					props,
					pathname: '/volunteer/tempe-bike-valet/manage'
				});
			},
			{
				mode: colorMode,
				props: {
					value: { register: true, cancel: true },
					saving: true
				}
			}
		);

		const hostSavingMetrics = await page.evaluate(() => {
			const savingParagraph = Array.from(document.querySelectorAll('p')).find(
				(p) => (p.textContent || '').trim() === 'Saving…'
			);
			return savingParagraph ? globalThis.__volunteerWcag.measureElement(savingParagraph) : null;
		});

		assert.ok(
			hostSavingMetrics,
			`Expected Saving… indicator in HostNotificationSettings (${colorMode})`
		);
		assert.ok(
			hostSavingMetrics.fgContrast >= 4.5,
			`HostNotificationSettings Saving… (${colorMode}) contrast ${hostSavingMetrics.fgContrast}:1 must be >= 4.5:1`
		);
	}

	await context.close();
});
