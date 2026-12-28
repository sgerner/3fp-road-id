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
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

/**
 * @typedef {{
 *   selector: string,
 *   text: string,
 *   color: string,
 *   backgroundColor: string,
 *   contrastRatio: number
 * }} ContrastSample
 */

/**
 * Measures foreground-vs-effective-background contrast for a list of selectors.
 * Composites semi-transparent ancestor backgrounds from documentElement down to each element.
 *
 * @param {import('playwright').Page} page
 * @param {string[]} selectors
 * @returns {Promise<{
 *   isDark: boolean,
 *   htmlColorScheme: string,
 *   editorColorScheme: string | null,
 *   editorBackground: string | null,
 *   toolbarIconFilter: string | null,
 *   tokens: {
 *     surface50: string,
 *     surface300: string,
 *     surface950: string,
 *     surface950Rgb: string
 *   },
 *   samples: Record<string, ContrastSample | null>
 * }>}
 */
async function auditSelectors(page, selectors) {
	return page.evaluate((selectorList) => {
		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true });
		if (!ctx) {
			throw new Error('Could not acquire 2d canvas context');
		}

		/**
		 * @param {string} cssColor
		 * @returns {[number, number, number, number]}
		 */
		const toRgba = (cssColor) => {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = 'rgba(0, 0, 0, 0)';
			ctx.fillStyle = cssColor;
			ctx.fillRect(0, 0, 1, 1);
			const data = ctx.getImageData(0, 0, 1, 1).data;
			return [data[0], data[1], data[2], data[3] / 255];
		};

		/**
		 * @param {[number, number, number, number]} top
		 * @param {[number, number, number, number]} bottom
		 * @returns {[number, number, number, number]}
		 */
		const compositeOver = (top, bottom) => {
			const a = top[3];
			if (a >= 0.999) return [top[0], top[1], top[2], 1];
			if (a <= 0.001) return bottom;
			return [
				Math.round(top[0] * a + bottom[0] * (1 - a)),
				Math.round(top[1] * a + bottom[1] * (1 - a)),
				Math.round(top[2] * a + bottom[2] * (1 - a)),
				1
			];
		};

		/**
		 * @param {number} channel
		 */
		const linearize = (channel) => {
			const s = channel / 255;
			return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		};

		/**
		 * @param {[number, number, number, number]} fg
		 * @param {[number, number, number, number]} bg
		 */
		const contrastRatio = (fg, bg) => {
			const lumFg =
				0.2126 * linearize(fg[0]) + 0.7152 * linearize(fg[1]) + 0.0722 * linearize(fg[2]);
			const lumBg =
				0.2126 * linearize(bg[0]) + 0.7152 * linearize(bg[1]) + 0.0722 * linearize(bg[2]);
			const lighter = Math.max(lumFg, lumBg);
			const darker = Math.min(lumFg, lumBg);
			return (lighter + 0.05) / (darker + 0.05);
		};

		/**
		 * @param {Element} el
		 * @returns {[number, number, number, number]}
		 */
		const effectiveBackgroundRgba = (el) => {
			/** @type {Element[]} */
			const chain = [];
			/** @type {Element | null} */
			let current = el;
			while (current) {
				chain.push(current);
				current = current.parentElement;
			}
			/** @type {[number, number, number, number]} */
			let acc = [255, 255, 255, 1];
			for (let i = chain.length - 1; i >= 0; i -= 1) {
				const bg = getComputedStyle(chain[i]).backgroundColor;
				if (!bg || bg === 'transparent') continue;
				const rgba = toRgba(bg);
				if (rgba[3] > 0.001) {
					acc = compositeOver(rgba, acc);
				}
			}
			return acc;
		};

		/**
		 * @param {string} varExpr
		 */
		const resolveColorVar = (varExpr) => {
			const probe = document.createElement('span');
			probe.style.color = varExpr;
			probe.style.position = 'absolute';
			probe.style.visibility = 'hidden';
			document.body.appendChild(probe);
			const computed = getComputedStyle(probe).color;
			probe.remove();
			return computed;
		};

		/**
		 * @param {[number, number, number, number]} rgba
		 */
		const formatRgb = (rgba) => `rgb(${rgba[0]}, ${rgba[1]}, ${rgba[2]})`;

		/** @type {Record<string, ContrastSample | null>} */
		const samples = {};
		for (const sel of selectorList) {
			const el = document.querySelector(sel);
			if (!el) {
				samples[sel] = null;
				continue;
			}
			const color = getComputedStyle(el).color;
			const bgRgba = effectiveBackgroundRgba(el);
			const fgRgba = compositeOver(toRgba(color), bgRgba);
			samples[sel] = {
				selector: sel,
				text: (el.textContent || '').trim().slice(0, 80),
				color,
				backgroundColor: formatRgb(bgRgba),
				contrastRatio: contrastRatio(fgRgba, bgRgba)
			};
		}

		const editorEl = document.querySelector('.learn-editor');
		const toolbarIconEl = document.querySelector('.toastui-editor-toolbar-icons');

		return {
			isDark: document.documentElement.classList.contains('dark'),
			htmlColorScheme: getComputedStyle(document.documentElement).colorScheme,
			editorColorScheme: editorEl ? getComputedStyle(editorEl).colorScheme : null,
			editorBackground: editorEl ? getComputedStyle(editorEl).backgroundColor : null,
			toolbarIconFilter: toolbarIconEl ? getComputedStyle(toolbarIconEl).filter : null,
			tokens: {
				surface50: resolveColorVar('var(--color-surface-50)'),
				surface300: resolveColorVar('var(--color-surface-300)'),
				surface950: resolveColorVar('var(--color-surface-950)'),
				surface950Rgb: formatRgb(toRgba(resolveColorVar('var(--color-surface-950)')))
			},
			samples
		};
	}, selectors);
}

/**
 * @param {import('playwright').Page} page
 * @param {boolean} dark
 */
async function setColorMode(page, dark) {
	await page.evaluate(async (isDark) => {
		document.documentElement.classList.toggle('dark', isDark);
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	}, dark);
}

/**
 * Measures an element's border contrast against its surface container background (e.g. bg-surface-900).
 *
 * @param {import('playwright').Locator} controlLocator
 * @param {import('playwright').Locator} cardLocator
 */
async function measureControlBorderContrast(controlLocator, cardLocator) {
	const cardHandle = await cardLocator.elementHandle();
	if (!cardHandle) return null;
	try {
		return await controlLocator.evaluate((control, card) => {
			if (!card) return null;

			const canvas = document.createElement('canvas');
			canvas.width = 1;
			canvas.height = 1;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) throw new Error('Could not acquire 2d canvas context');

			/** @param {string} cssColor @returns {[number, number, number, number]} */
			const toRgba = (cssColor) => {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = 'rgba(0, 0, 0, 0)';
				ctx.fillStyle = cssColor;
				ctx.fillRect(0, 0, 1, 1);
				const data = ctx.getImageData(0, 0, 1, 1).data;
				return [data[0], data[1], data[2], data[3] / 255];
			};

			/**
			 * @param {[number, number, number, number]} top
			 * @param {[number, number, number, number]} bottom
			 * @returns {[number, number, number, number]}
			 */
			const compositeOver = (top, bottom) => {
				const a = top[3];
				if (a >= 0.999) return [top[0], top[1], top[2], 1];
				if (a <= 0.001) return bottom;
				return [
					Math.round(top[0] * a + bottom[0] * (1 - a)),
					Math.round(top[1] * a + bottom[1] * (1 - a)),
					Math.round(top[2] * a + bottom[2] * (1 - a)),
					1
				];
			};

			/** @param {number} channel */
			const linearize = (channel) => {
				const s = channel / 255;
				return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			};

			/**
			 * @param {[number, number, number, number]} fg
			 * @param {[number, number, number, number]} bg
			 */
			const contrastRatio = (fg, bg) => {
				const lumFg =
					0.2126 * linearize(fg[0]) + 0.7152 * linearize(fg[1]) + 0.0722 * linearize(fg[2]);
				const lumBg =
					0.2126 * linearize(bg[0]) + 0.7152 * linearize(bg[1]) + 0.0722 * linearize(bg[2]);
				const lighter = Math.max(lumFg, lumBg);
				const darker = Math.min(lumFg, lumBg);
				return (lighter + 0.05) / (darker + 0.05);
			};

			const cardBg = toRgba(getComputedStyle(card).backgroundColor);
			const style = getComputedStyle(control);
			const borderColor = style.borderTopColor;
			const borderRgba = compositeOver(toRgba(borderColor), cardBg);

			return {
				borderColor,
				borderWidth: style.borderTopWidth,
				backgroundColor: style.backgroundColor,
				cardBackgroundColor: getComputedStyle(card).backgroundColor,
				contrastRatio: contrastRatio(borderRgba, cardBg)
			};
		}, cardHandle);
	} finally {
		await cardHandle.dispose();
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'learn-authoring-contrast-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/learn/new');
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				state: {},
				error: null
			};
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
		'virtual:learn-authoring-contrast-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import LearnLayout from '/src/routes/learn/+layout.svelte';
			import LearnAuthoringForm from '/src/lib/components/learn/LearnAuthoringForm.svelte';

			let activeInstance = null;

			globalThis.__mountLearnAuthoring = async ({ pathname, data, editing = false }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data;

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-learn-leaf></div>',
					setup(target) {
						const leaf = mount(LearnAuthoringForm, {
							target,
							props: { data, form: null, editing }
						});
						return () => unmount(leaf);
					}
				}));

				const learnSnippet = createRawSnippet(() => ({
					render: () => '<div data-learn-slot></div>',
					setup(target) {
						const learn = mount(LearnLayout, {
							target,
							props: { data, children: pageSnippet }
						});
						return () => unmount(learn);
					}
				}));

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: { id: 'author-1', email: 'author@3fp.org' },
								userProfile: { full_name: 'Trail Editor' },
								ownedGroups: [],
								claimedCodes: [],
								isMicrosite: false,
								turnstileEnabled: false
							},
							children: learnSnippet
						}
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__AUTHORING_CONTRAST_READY = true;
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
				name: 'learn-authoring-contrast-virtuals',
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
				input: 'virtual:learn-authoring-contrast-harness',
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
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(appHtml);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(clientCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	await sharedBrowser?.close();
	await sharedHarness?.close();
});

const SAMPLE_MARKDOWN = [
	'# Riding Outside the Door Zone',
	'',
	'Keep at least three feet of clearance from parked cars and check `mirror-check` cues.',
	'',
	'## Pre-Ride Lighting Checklist',
	'',
	'- Front white light mounted steady for visibility',
	'- Rear red light aimed level with approaching traffic',
	'',
	'> Predictable lane positioning gives drivers time to pass safely.',
	'',
	'Read the [Safe Passing Laws](https://3fp.org/learn/safe-passing-laws) guide for state rules.',
	'',
	'```js',
	'const clearanceFeet = 3;',
	'```'
].join('\n');

test('Learn authoring header, WYSIWYG editor, Markdown source, and Markdown preview meet WCAG 2.1 AA contrast in light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const authoringData = {
		user: { id: 'author-1', email: 'author@3fp.org' },
		categories: [{ slug: 'safety', name: 'Safety' }],
		subcategories: [],
		learnMediaAvailable: true,
		articleAssets: [],
		recentAssets: [],
		archiveAssets: [],
		initialValues: {
			title: 'Riding Outside the Door Zone',
			summary: 'How to avoid parked-car dooring hazards on urban streets.',
			categoryName: 'Safety',
			subcategorySlug: '',
			bodyMarkdown: SAMPLE_MARKDOWN,
			editorMode: 'wysiwyg'
		}
	};

	const context = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__AUTHORING_CONTRAST_READY)
		);
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountLearnAuthoring(payload);
			},
			{ pathname: '/learn/new', data: authoringData, editing: false }
		);

		await page.locator('.learn-editor .toastui-editor.ww-mode .ProseMirror h1').waitFor({
			state: 'visible',
			timeout: 15_000
		});

		const wysiwygSelectors = [
			'main header h1',
			'main header p',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror h1',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror h2',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror p',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror li',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror blockquote',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror code',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror pre code',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror a'
		];

		for (const isDark of [true, false]) {
			const modeLabel = isDark ? 'dark' : 'light';
			await setColorMode(page, isDark);

			const report = await auditSelectors(page, wysiwygSelectors);
			assert.equal(report.isDark, isDark);
			assert.equal(report.htmlColorScheme, isDark ? 'dark' : 'light');
			assert.equal(
				report.editorColorScheme,
				'dark',
				`expected .learn-editor color-scheme to stay dark in ${modeLabel} mode`
			);
			assert.equal(
				report.editorBackground,
				report.tokens.surface950,
				`expected .learn-editor background to be --color-surface-950 in ${modeLabel} mode`
			);
			assert.match(
				report.toolbarIconFilter || '',
				/invert\(1\)/,
				`expected toolbar icon inversion to remain intact in ${modeLabel} mode`
			);

			const h1 = report.samples['main header h1'];
			const subtitle = report.samples['main header p'];
			assert.ok(h1, `expected header h1 in ${modeLabel} mode`);
			assert.ok(subtitle, `expected header subtitle in ${modeLabel} mode`);
			assert.equal(h1.color, report.tokens.surface50, `h1 color in ${modeLabel} mode`);
			assert.equal(
				h1.backgroundColor,
				report.tokens.surface950Rgb,
				`h1 background in ${modeLabel} mode`
			);
			assert.equal(subtitle.color, report.tokens.surface300, `subtitle color in ${modeLabel} mode`);
			assert.equal(
				subtitle.backgroundColor,
				report.tokens.surface950Rgb,
				`subtitle background in ${modeLabel} mode`
			);

			for (const selector of wysiwygSelectors) {
				const sample = report.samples[selector];
				assert.ok(sample, `expected element matching ${selector} in ${modeLabel} mode`);
				assert.ok(
					sample.contrastRatio >= 4.5,
					`expected ${selector} contrast >= 4.5 in ${modeLabel} mode, got ${sample.contrastRatio.toFixed(2)} (${sample.color} on ${sample.backgroundColor})`
				);
			}

			// Verify editor wrapper fills the full FullBleedShell height with bg-surface-950
			const layoutMetrics = await page.evaluate(() => {
				const wrapper = document.querySelector('main .bg-surface-950.flex-1');
				const shell = wrapper?.parentElement;
				if (!wrapper || !shell) return null;
				const wrapperRect = wrapper.getBoundingClientRect();
				const shellRect = shell.getBoundingClientRect();
				return {
					wrapperHeight: wrapperRect.height,
					shellHeight: shellRect.height,
					wrapperBottom: wrapperRect.bottom,
					shellBottom: shellRect.bottom
				};
			});
			assert.ok(layoutMetrics, `expected bg-surface-950 flex-1 wrapper in ${modeLabel} mode`);
			assert.ok(
				Math.abs(layoutMetrics.wrapperBottom - layoutMetrics.shellBottom) <= 2,
				`expected editor route wrapper to fill FullBleedShell height in ${modeLabel} mode (wrapperBottom=${layoutMetrics.wrapperBottom}, shellBottom=${layoutMetrics.shellBottom})`
			);
		}

		// Switch to Markdown mode and verify Markdown source, tabs, and Markdown preview in light & dark modes
		await page
			.locator('[role="group"][aria-label="Editor format"] button', { hasText: 'Markdown' })
			.click();
		await page
			.locator('.learn-editor .toastui-editor-md-container .toastui-editor-md-heading1')
			.waitFor({ state: 'visible', timeout: 15_000 });

		const markdownSourceSelectors = [
			'.learn-editor .toastui-editor-md-tab-container .tab-item.active',
			'.learn-editor .toastui-editor-md-tab-container .tab-item:not(.active)',
			'.learn-editor .toastui-editor-md-container .ProseMirror',
			'.learn-editor .toastui-editor-md-container .toastui-editor-md-heading1',
			'.learn-editor .toastui-editor-md-container .toastui-editor-md-code',
			'.learn-editor .toastui-editor-md-container .toastui-editor-md-code-block-line-background'
		];

		for (const isDark of [false, true]) {
			const modeLabel = isDark ? 'dark' : 'light';
			await setColorMode(page, isDark);

			const report = await auditSelectors(page, markdownSourceSelectors);
			assert.equal(report.isDark, isDark);
			assert.equal(report.editorColorScheme, 'dark');

			for (const selector of markdownSourceSelectors) {
				const sample = report.samples[selector];
				assert.ok(sample, `expected element matching ${selector} in ${modeLabel} mode`);
				assert.ok(
					sample.contrastRatio >= 4.5,
					`expected ${selector} contrast >= 4.5 in ${modeLabel} mode, got ${sample.contrastRatio.toFixed(2)} (${sample.color} on ${sample.backgroundColor})`
				);
			}
		}

		// Switch to Preview tab and audit rendered Markdown preview
		await page
			.locator('.learn-editor .toastui-editor-md-tab-container .tab-item', {
				hasText: 'Preview'
			})
			.click();
		await page
			.locator('.learn-editor .toastui-editor-md-preview .toastui-editor-contents h1')
			.waitFor({ state: 'visible', timeout: 15_000 });

		const markdownPreviewSelectors = [
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents h1',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents h2',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents p',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents li',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents blockquote',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents code',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents pre code',
			'.learn-editor .toastui-editor-md-preview .toastui-editor-contents a'
		];

		for (const isDark of [false, true]) {
			const modeLabel = isDark ? 'dark' : 'light';
			await setColorMode(page, isDark);

			const report = await auditSelectors(page, markdownPreviewSelectors);
			assert.equal(report.isDark, isDark);
			assert.equal(report.editorColorScheme, 'dark');

			for (const selector of markdownPreviewSelectors) {
				const sample = report.samples[selector];
				assert.ok(sample, `expected element matching ${selector} in ${modeLabel} mode`);
				assert.ok(
					sample.contrastRatio >= 4.5,
					`expected ${selector} contrast >= 4.5 in ${modeLabel} mode, got ${sample.contrastRatio.toFixed(2)} (${sample.color} on ${sample.backgroundColor})`
				);
			}
		}

		// Switch back to Write tab and verify Toast UI Link popup contrast in light mode
		await page
			.locator('.learn-editor .toastui-editor-md-tab-container .tab-item', {
				hasText: 'Write'
			})
			.click();
		await setColorMode(page, false);
		await page.locator('.learn-editor .toastui-editor-toolbar button.link').click();
		await page.locator('.learn-editor .toastui-editor-popup-add-link').waitFor({
			state: 'visible',
			timeout: 5_000
		});
		const popupReport = await auditSelectors(page, [
			'.learn-editor .toastui-editor-popup-add-link label',
			'.learn-editor .toastui-editor-popup-add-link input[type="text"]'
		]);
		for (const selector of [
			'.learn-editor .toastui-editor-popup-add-link label',
			'.learn-editor .toastui-editor-popup-add-link input[type="text"]'
		]) {
			const sample = popupReport.samples[selector];
			assert.ok(sample, `expected popup element ${selector}`);
			assert.ok(
				sample.contrastRatio >= 4.5,
				`expected popup ${selector} contrast >= 4.5 in light mode, got ${sample.contrastRatio.toFixed(2)} (${sample.color} on ${sample.backgroundColor})`
			);
		}
	} finally {
		await context.close();
	}
});

test('/learn/[slug]/edit keeps dark-surface contrast for header and editor in light mode', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const editData = {
		user: { id: 'author-1', email: 'author@3fp.org' },
		article: {
			id: 'article-edit-1',
			slug: 'door-zone-safety',
			title: 'Door Zone Safety'
		},
		categories: [{ slug: 'safety', name: 'Safety' }],
		subcategories: [],
		learnMediaAvailable: true,
		articleAssets: [],
		recentAssets: [],
		archiveAssets: [],
		initialValues: {
			title: 'Door Zone Safety',
			summary: 'Keep clear of opening car doors.',
			categoryName: 'Safety',
			subcategorySlug: '',
			bodyMarkdown: '## Lane Position\n\nRide far enough left to stay clear of opening doors.',
			editorMode: 'wysiwyg'
		}
	};

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/learn/door-zone-safety/edit`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__AUTHORING_CONTRAST_READY)
		);
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountLearnAuthoring(payload);
			},
			{ pathname: '/learn/door-zone-safety/edit', data: editData, editing: true }
		);

		await page.locator('.learn-editor .toastui-editor.ww-mode .ProseMirror h2').waitFor({
			state: 'visible',
			timeout: 15_000
		});

		await setColorMode(page, false);
		const selectors = [
			'main header h1',
			'main header p',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror h2',
			'.learn-editor .toastui-editor.ww-mode .ProseMirror p'
		];
		const report = await auditSelectors(page, selectors);

		assert.equal(report.isDark, false);
		assert.equal(report.samples['main header h1']?.text, 'Edit article');
		assert.equal(report.samples['main header h1']?.color, report.tokens.surface50);
		assert.equal(report.samples['main header h1']?.backgroundColor, report.tokens.surface950Rgb);
		assert.equal(report.samples['main header p']?.color, report.tokens.surface300);
		assert.equal(report.samples['main header p']?.backgroundColor, report.tokens.surface950Rgb);

		for (const selector of selectors) {
			const sample = report.samples[selector];
			assert.ok(sample, `expected ${selector} on /learn/[slug]/edit`);
			assert.ok(
				sample.contrastRatio >= 4.5,
				`expected ${selector} contrast >= 4.5 in light mode, got ${sample.contrastRatio.toFixed(2)}`
			);
		}
	} finally {
		await context.close();
	}
});

test('LearnWritingAssistant alt-text audit isolates role="status" and maintains >= 3:1 control border contrast in light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const auditData = {
		user: { id: 'author-1', email: 'author@3fp.org' },
		categories: [{ slug: 'safety', name: 'Safety' }],
		subcategories: [],
		learnMediaAvailable: true,
		articleAssets: [],
		recentAssets: [],
		archiveAssets: [],
		initialValues: {
			title: 'Door Zone Clearance',
			summary: 'Keep clear of opening car doors.',
			categoryName: 'Safety',
			subcategorySlug: '',
			bodyMarkdown: [
				'## Lane Position',
				'',
				'![IMG_4021.jpg](https://3fp.org/media/door-zone-clearance.jpg)',
				'',
				'Ride at least three feet clear of parked cars.'
			].join('\n'),
			editorMode: 'wysiwyg'
		}
	};

	const context = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
	const page = await context.newPage();

	try {
		await page.route('**/api/learn/ai', async (route) => {
			const request = route.request();
			const body = request.postDataJSON?.() ?? {};
			assert.equal(body.action, 'audit_alt');
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					totalImages: 1,
					proposals: [
						{
							index: 0,
							imageUrl: 'https://3fp.org/media/door-zone-clearance.jpg',
							currentAlt: 'IMG_4021.jpg',
							proposedAlt: 'Cyclist riding three feet clear of parked cars along a city street',
							isDecorative: false,
							isSoleLinkContent: false,
							isCanvaLink: false,
							enclosingLinkUrl: '',
							sectionHeading: 'Lane Position',
							status: 'filename'
						}
					]
				})
			});
		});

		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__AUTHORING_CONTRAST_READY)
		);
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountLearnAuthoring(payload);
			},
			{ pathname: '/learn/new', data: auditData, editing: false }
		);

		await page.locator('.learn-editor .toastui-editor.ww-mode .ProseMirror h2').waitFor({
			state: 'visible',
			timeout: 15_000
		});

		// Start in light mode to verify forced-dark audit panel behavior
		await setColorMode(page, false);

		// The status region is mounted before any message and takes up no layout space
		const idleStatus = await page.evaluate(() => {
			const status = /** @type {any} */ (window);
			status.__AUDIT_STATUS = document.querySelector(
				'section[aria-label="Article metadata and draft"] [role="status"]'
			);
			const panel = status.__AUDIT_STATUS?.parentElement?.parentElement;
			return {
				text: status.__AUDIT_STATUS?.textContent?.trim(),
				panelPosition: panel ? getComputedStyle(panel).position : null,
				panelWidth: panel?.getBoundingClientRect().width,
				controls: panel?.querySelectorAll('input, button, select, textarea, [role="alert"]').length
			};
		});
		assert.deepEqual(idleStatus, {
			text: '',
			panelPosition: 'absolute',
			panelWidth: 1,
			controls: 0
		});

		await page.getByRole('button', { name: 'Audit image alt text' }).click();
		await page.locator('#audit-alt-input-0').waitFor({ state: 'visible', timeout: 5_000 });

		const cardLocator = page.locator('.bg-surface-900:has(#audit-alt-input-0)');
		const inputLocator = page.locator('#audit-alt-input-0');
		const selectCheckboxLocator = cardLocator.locator(
			'label:has-text("Current alt:") input[type="checkbox"]'
		);
		const decorativeCheckboxLocator = cardLocator.locator(
			'label:has-text("Decorative image") input[type="checkbox"]'
		);

		// Verify live region isolation and dark color-scheme on outer audit panel
		const liveRegionAudit = await page.evaluate(() => {
			const input = document.querySelector('#audit-alt-input-0');
			const panel = input?.parentElement?.closest('.bg-surface-950');
			const statusRegion = panel?.querySelector('[role="status"]');
			const interactiveInStatus = statusRegion
				? statusRegion.querySelectorAll('input, button, select, textarea, [role="alert"]').length
				: -1;
			return {
				panelRole: panel?.getAttribute('role'),
				panelAriaLive: panel?.getAttribute('aria-live'),
				panelColorScheme: panel ? getComputedStyle(panel).colorScheme : null,
				statusExists: Boolean(statusRegion),
				statusAriaLive: statusRegion?.getAttribute('aria-live'),
				statusText: (statusRegion?.textContent || '').trim(),
				interactiveInStatus
			};
		});

		assert.equal(liveRegionAudit.panelRole, null, 'outer audit panel must not set role="status"');
		assert.equal(
			liveRegionAudit.panelAriaLive,
			null,
			'outer audit panel must not set aria-live="polite"'
		);
		assert.equal(
			liveRegionAudit.panelColorScheme,
			'dark',
			'outer audit panel must force dark color-scheme in light mode'
		);
		assert.equal(
			liveRegionAudit.statusExists,
			true,
			'dedicated role="status" container must exist'
		);
		assert.equal(liveRegionAudit.statusAriaLive, 'polite');
		assert.equal(
			await page.evaluate(
				() =>
					/** @type {any} */ (window).__AUDIT_STATUS?.isConnected &&
					/** @type {any} */ (window).__AUDIT_STATUS.textContent.includes('Flagged 1 image(s)')
			),
			true,
			'the first message must land in the already-mounted status region'
		);

		// Inherited text on the forced-dark section stays readable in light mode
		const inheritedText = await auditSelectors(page, [
			'section[aria-label="Article metadata and draft"] > label > span',
			'section[aria-label="Article metadata and draft"] [role="status"] p',
			'label[for="audit-alt-input-0"]'
		]);
		for (const [selector, sample] of Object.entries(inheritedText.samples)) {
			assert.ok(sample, `expected ${selector}`);
			assert.ok(
				sample.contrastRatio >= 4.5,
				`${selector} contrast ${sample.contrastRatio.toFixed(2)}:1 is below 4.5:1`
			);
		}
		assert.match(liveRegionAudit.statusText, /Flagged 1 image\(s\)/);
		assert.equal(
			liveRegionAudit.interactiveInStatus,
			0,
			'role="status" must not contain interactive controls or role="alert"'
		);

		// Verify resting and focused border contrast >= 3:1 in both light and dark modes
		for (const isDark of [false, true]) {
			const modeLabel = isDark ? 'dark' : 'light';
			await setColorMode(page, isDark);

			// Ensure no control is focused before resting measurements
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});

			// 1. Replacement alt-text <input> resting & focused
			const inputResting = await measureControlBorderContrast(inputLocator, cardLocator);
			assert.ok(inputResting, `expected alt-text input in ${modeLabel} mode`);
			assert.ok(
				inputResting.contrastRatio >= 3,
				`expected alt-text input resting border contrast >= 3.0 in ${modeLabel} mode, got ${inputResting.contrastRatio.toFixed(2)} (${inputResting.borderColor} on ${inputResting.cardBackgroundColor})`
			);

			await inputLocator.focus();
			const inputFocused = await measureControlBorderContrast(inputLocator, cardLocator);
			assert.ok(inputFocused, `expected focused alt-text input in ${modeLabel} mode`);
			assert.ok(
				inputFocused.contrastRatio >= 3,
				`expected alt-text input focused border contrast >= 3.0 in ${modeLabel} mode, got ${inputFocused.contrastRatio.toFixed(2)} (${inputFocused.borderColor} on ${inputFocused.cardBackgroundColor})`
			);

			// 2. Selection checkbox: checked resting, unchecked resting, and focused
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			const selectCheckedResting = await measureControlBorderContrast(
				selectCheckboxLocator,
				cardLocator
			);
			assert.ok(selectCheckedResting, `expected selection checkbox in ${modeLabel} mode`);
			assert.ok(
				selectCheckedResting.contrastRatio >= 3,
				`expected checked selection checkbox resting border contrast >= 3.0 in ${modeLabel} mode, got ${selectCheckedResting.contrastRatio.toFixed(2)} (${selectCheckedResting.borderColor} on ${selectCheckedResting.cardBackgroundColor})`
			);

			await selectCheckboxLocator.uncheck();
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			const selectUncheckedResting = await measureControlBorderContrast(
				selectCheckboxLocator,
				cardLocator
			);
			assert.ok(
				selectUncheckedResting,
				`expected unchecked selection checkbox in ${modeLabel} mode`
			);
			assert.ok(
				selectUncheckedResting.contrastRatio >= 3,
				`expected unchecked selection checkbox resting border contrast >= 3.0 in ${modeLabel} mode, got ${selectUncheckedResting.contrastRatio.toFixed(2)} (${selectUncheckedResting.borderColor} on ${selectUncheckedResting.cardBackgroundColor})`
			);

			await selectCheckboxLocator.focus();
			const selectFocused = await measureControlBorderContrast(selectCheckboxLocator, cardLocator);
			assert.ok(selectFocused, `expected focused selection checkbox in ${modeLabel} mode`);
			assert.ok(
				selectFocused.contrastRatio >= 3,
				`expected selection checkbox focused border contrast >= 3.0 in ${modeLabel} mode, got ${selectFocused.contrastRatio.toFixed(2)} (${selectFocused.borderColor} on ${selectFocused.cardBackgroundColor})`
			);
			await selectCheckboxLocator.check();

			// 3. Decorative checkbox: resting and focused
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			const decorativeResting = await measureControlBorderContrast(
				decorativeCheckboxLocator,
				cardLocator
			);
			assert.ok(decorativeResting, `expected decorative checkbox in ${modeLabel} mode`);
			assert.ok(
				decorativeResting.contrastRatio >= 3,
				`expected decorative checkbox resting border contrast >= 3.0 in ${modeLabel} mode, got ${decorativeResting.contrastRatio.toFixed(2)} (${decorativeResting.borderColor} on ${decorativeResting.cardBackgroundColor})`
			);

			await decorativeCheckboxLocator.focus();
			const decorativeFocused = await measureControlBorderContrast(
				decorativeCheckboxLocator,
				cardLocator
			);
			assert.ok(decorativeFocused, `expected focused decorative checkbox in ${modeLabel} mode`);
			assert.ok(
				decorativeFocused.contrastRatio >= 3,
				`expected decorative checkbox focused border contrast >= 3.0 in ${modeLabel} mode, got ${decorativeFocused.contrastRatio.toFixed(2)} (${decorativeFocused.borderColor} on ${decorativeFocused.cardBackgroundColor})`
			);
		}

		// Verify decorative checkbox disables the alt-text input with muted styling
		await setColorMode(page, false);
		await decorativeCheckboxLocator.check();
		const disabledState = await page.evaluate(() => {
			const input = /** @type {HTMLInputElement | null} */ (
				document.querySelector('#audit-alt-input-0')
			);
			return {
				disabled: Boolean(input?.disabled),
				opacity: input ? Number(getComputedStyle(input).opacity) : 1
			};
		});
		assert.equal(disabledState.disabled, true, 'decorative checkbox should disable alt-text input');
		assert.ok(
			disabledState.opacity <= 0.6,
			`expected disabled alt-text input to keep muted opacity, got ${disabledState.opacity}`
		);
		await decorativeCheckboxLocator.uncheck();

		// Verify status live region updates on apply and undo without wrapping buttons
		await page.getByRole('button', { name: 'Apply alt text updates' }).click();
		const afterApply = await page.evaluate(() => {
			const statusRegion = Array.from(document.querySelectorAll('[role="status"]')).find((el) =>
				(el.textContent || '').includes('Updated alt text on 1 image(s).')
			);
			return {
				found: Boolean(statusRegion),
				interactiveCount: statusRegion
					? statusRegion.querySelectorAll('input, button, select, textarea').length
					: -1
			};
		});
		assert.equal(afterApply.found, true, 'expected role="status" to announce applied replacement');
		assert.equal(
			afterApply.interactiveCount,
			0,
			'Undo draft button must stay outside role="status"'
		);

		await page.getByRole('button', { name: 'Undo draft' }).click();
		const afterUndo = await page.evaluate(() => {
			const statusRegion = Array.from(document.querySelectorAll('[role="status"]')).find((el) =>
				(el.textContent || '').includes('Reverted draft to previous markdown.')
			);
			return {
				found: Boolean(statusRegion),
				interactiveCount: statusRegion
					? statusRegion.querySelectorAll('input, button, select, textarea').length
					: -1
			};
		});
		assert.equal(afterUndo.found, true, 'expected role="status" to announce undo result');
		assert.equal(afterUndo.interactiveCount, 0);
	} finally {
		await context.close();
	}
});

test('LearnMediaUploader forces dark color-scheme and meets contrast for preview dialog checkbox and pagination text in light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const sampleSvgDataUrl =
		'data:image/svg+xml,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#334155"/></svg>'
		);

	const mediaAssets = Array.from({ length: 14 }, (_, idx) => ({
		id: `asset-${idx + 1}`,
		file_name: `lane-clearance-${idx + 1}.png`,
		mime_type: 'image/png',
		size_bytes: 24_576 + idx * 512,
		public_url: `${sampleSvgDataUrl}#asset-${idx + 1}`,
		alt_text: `Cyclist keeping three feet of clearance from parked cars (${idx + 1})`,
		is_decorative: false,
		created_at: '2026-04-01T12:00:00Z'
	}));

	const mediaData = {
		user: { id: 'author-1', email: 'author@3fp.org' },
		categories: [{ slug: 'safety', name: 'Safety' }],
		subcategories: [],
		learnMediaAvailable: true,
		articleAssets: [],
		recentAssets: mediaAssets,
		archiveAssets: [],
		initialValues: {
			title: 'Door Zone Clearance',
			summary: 'Keep clear of opening car doors.',
			categoryName: 'Safety',
			subcategorySlug: '',
			bodyMarkdown: '## Lane Position\n\nRide at least three feet clear of parked cars.',
			editorMode: 'wysiwyg'
		}
	};

	const context = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
	const page = await context.newPage();

	try {
		await page.route('**/api/learn/assets', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			});
		});

		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__AUTHORING_CONTRAST_READY)
		);
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountLearnAuthoring(payload);
			},
			{ pathname: '/learn/new', data: mediaData, editing: false }
		);

		await page.locator('.learn-editor .toastui-editor.ww-mode .ProseMirror h2').waitFor({
			state: 'visible',
			timeout: 15_000
		});

		// Open the embedded LearnMediaUploader details panel
		const mediaDetails = page.locator('details', {
			hasText: 'Photos, files, and attachments'
		});
		await mediaDetails.locator('summary').click();

		const uploaderSection = mediaDetails.locator('section').first();
		await uploaderSection.waitFor({ state: 'visible', timeout: 5_000 });

		const paginationSummary = uploaderSection.locator('p', { hasText: /^Showing 1–12 of 14$/ });
		await paginationSummary.waitFor({ state: 'visible', timeout: 5_000 });

		// Verify uploader <section> color-scheme and pagination summary text contrast in light & dark modes
		for (const isDark of [false, true]) {
			const modeLabel = isDark ? 'dark' : 'light';
			await setColorMode(page, isDark);

			const sectionColorScheme = await uploaderSection.evaluate(
				(el) => getComputedStyle(el).colorScheme
			);
			assert.equal(
				sectionColorScheme,
				'dark',
				`expected LearnMediaUploader <section> color-scheme to be dark in ${modeLabel} mode`
			);

			const paginationSelector = 'details section p.text-surface-300';
			const report = await auditSelectors(page, [paginationSelector]);
			const summarySample = await paginationSummary.evaluate((el) => {
				const canvas = document.createElement('canvas');
				canvas.width = 1;
				canvas.height = 1;
				const ctx = canvas.getContext('2d', { willReadFrequently: true });
				if (!ctx) throw new Error('Could not acquire 2d canvas context');

				/** @param {string} cssColor @returns {[number, number, number, number]} */
				const toRgba = (cssColor) => {
					ctx.clearRect(0, 0, 1, 1);
					ctx.fillStyle = 'rgba(0, 0, 0, 0)';
					ctx.fillStyle = cssColor;
					ctx.fillRect(0, 0, 1, 1);
					const data = ctx.getImageData(0, 0, 1, 1).data;
					return [data[0], data[1], data[2], data[3] / 255];
				};

				/**
				 * @param {[number, number, number, number]} top
				 * @param {[number, number, number, number]} bottom
				 * @returns {[number, number, number, number]}
				 */
				const compositeOver = (top, bottom) => {
					const a = top[3];
					if (a >= 0.999) return [top[0], top[1], top[2], 1];
					if (a <= 0.001) return bottom;
					return [
						Math.round(top[0] * a + bottom[0] * (1 - a)),
						Math.round(top[1] * a + bottom[1] * (1 - a)),
						Math.round(top[2] * a + bottom[2] * (1 - a)),
						1
					];
				};

				/** @param {number} channel */
				const linearize = (channel) => {
					const s = channel / 255;
					return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				};

				/** @type {Element[]} */
				const chain = [];
				/** @type {Element | null} */
				let current = el;
				while (current) {
					chain.push(current);
					current = current.parentElement;
				}
				/** @type {[number, number, number, number]} */
				let bgRgba = [255, 255, 255, 1];
				for (let i = chain.length - 1; i >= 0; i -= 1) {
					const bg = getComputedStyle(chain[i]).backgroundColor;
					if (!bg || bg === 'transparent') continue;
					const rgba = toRgba(bg);
					if (rgba[3] > 0.001) {
						bgRgba = compositeOver(rgba, bgRgba);
					}
				}
				const color = getComputedStyle(el).color;
				const fgRgba = compositeOver(toRgba(color), bgRgba);
				const lumFg =
					0.2126 * linearize(fgRgba[0]) +
					0.7152 * linearize(fgRgba[1]) +
					0.0722 * linearize(fgRgba[2]);
				const lumBg =
					0.2126 * linearize(bgRgba[0]) +
					0.7152 * linearize(bgRgba[1]) +
					0.0722 * linearize(bgRgba[2]);
				const lighter = Math.max(lumFg, lumBg);
				const darker = Math.min(lumFg, lumBg);
				return {
					text: (el.textContent || '').trim(),
					color,
					backgroundColor: `rgb(${bgRgba[0]}, ${bgRgba[1]}, ${bgRgba[2]})`,
					contrastRatio: (lighter + 0.05) / (darker + 0.05)
				};
			});

			assert.equal(report.isDark, isDark);
			assert.equal(summarySample.text, 'Showing 1–12 of 14');
			assert.ok(
				summarySample.contrastRatio >= 4.5,
				`expected pagination range text contrast >= 4.5 in ${modeLabel} mode, got ${summarySample.contrastRatio.toFixed(2)} (${summarySample.color} on ${summarySample.backgroundColor})`
			);
		}

		// Open preview dialog for the first image asset
		await uploaderSection
			.getByRole('button', { name: /Preview\s*,\s*lane-clearance-1\.png/i })
			.click();

		const previewDialog = page.locator('dialog[open][aria-label="Preview lane-clearance-1.png"]');
		await previewDialog.waitFor({ state: 'visible', timeout: 5_000 });

		const altPanelLocator = previewDialog.locator('.bg-surface-900:has(input[type="checkbox"])');
		const decorativeCheckboxLocator = altPanelLocator.locator(
			'label:has-text("Decorative image") input[type="checkbox"]'
		);
		await decorativeCheckboxLocator.waitFor({ state: 'visible', timeout: 5_000 });

		for (const isDark of [false, true]) {
			const modeLabel = isDark ? 'dark' : 'light';
			await setColorMode(page, isDark);

			const dialogColorScheme = await previewDialog.evaluate(
				(el) => getComputedStyle(el).colorScheme
			);
			assert.equal(
				dialogColorScheme,
				'dark',
				`expected LearnMediaUploader preview <dialog> color-scheme to be dark in ${modeLabel} mode`
			);

			// 1. Unchecked resting state
			if (await decorativeCheckboxLocator.isChecked()) {
				await decorativeCheckboxLocator.uncheck();
			}
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			const uncheckedResting = await measureControlBorderContrast(
				decorativeCheckboxLocator,
				altPanelLocator
			);
			assert.ok(uncheckedResting, `expected unchecked decorative checkbox in ${modeLabel} mode`);
			assert.ok(
				uncheckedResting.contrastRatio >= 3,
				`expected unchecked decorative checkbox border contrast >= 3.0 in ${modeLabel} mode, got ${uncheckedResting.contrastRatio.toFixed(2)} (${uncheckedResting.borderColor} on ${uncheckedResting.cardBackgroundColor})`
			);

			// 2. Checked resting state
			await decorativeCheckboxLocator.check();
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			const checkedResting = await measureControlBorderContrast(
				decorativeCheckboxLocator,
				altPanelLocator
			);
			assert.ok(checkedResting, `expected checked decorative checkbox in ${modeLabel} mode`);
			assert.ok(
				checkedResting.contrastRatio >= 3,
				`expected checked decorative checkbox border contrast >= 3.0 in ${modeLabel} mode, got ${checkedResting.contrastRatio.toFixed(2)} (${checkedResting.borderColor} on ${checkedResting.cardBackgroundColor})`
			);

			// 3. Focused state (unchecked and focused)
			await decorativeCheckboxLocator.uncheck();
			await decorativeCheckboxLocator.focus();
			const focused = await measureControlBorderContrast(
				decorativeCheckboxLocator,
				altPanelLocator
			);
			assert.ok(focused, `expected focused decorative checkbox in ${modeLabel} mode`);
			assert.ok(
				focused.contrastRatio >= 3,
				`expected focused decorative checkbox border contrast >= 3.0 in ${modeLabel} mode, got ${focused.contrastRatio.toFixed(2)} (${focused.borderColor} on ${focused.cardBackgroundColor})`
			);
		}
	} finally {
		await context.close();
	}
});
