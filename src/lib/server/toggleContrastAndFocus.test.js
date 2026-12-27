import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return readFileSync(resolve(ROOT_DIR, relativePath), 'utf8');
}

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

test('Toggle uses semantic high-contrast tokens, admin layout scopes color-scheme: dark, and Toggle compiles cleanly in Svelte 5 runes mode', () => {
	const toggleSource = readRepoFile('src/lib/components/ui/Toggle.svelte');
	const adminLayoutSource = readRepoFile('src/routes/admin/+layout.svelte');

	// Verify semantic tokens replace the old low-contrast presets and focus outline
	assert.match(toggleSource, /\bbg-primary-500\b/);
	assert.match(toggleSource, /\bbg-surface-950\b/);
	assert.match(toggleSource, /--control-border-focus/);
	assert.match(toggleSource, /--control-border-adaptive/);
	assert.match(
		toggleSource,
		/light-dark\(var\(--color-surface-200\),\s*var\(--color-surface-800\)\)/
	);
	assert.match(
		toggleSource,
		/light-dark\(var\(--color-surface-950\),\s*var\(--color-surface-50\)\)/
	);
	assert.match(toggleSource, /\bh-6 w-11\b/);
	assert.match(toggleSource, /\bh-4 w-4\b/);
	assert.match(toggleSource, /\btranslate-x-5\b/);
	assert.match(toggleSource, /\bpointer-coarse:min-h-11\b/);
	assert.match(toggleSource, /\bpointer-coarse:min-w-11\b/);
	assert.match(toggleSource, /\bcursor-not-allowed\b/);
	assert.match(toggleSource, /\bopacity-50\b/);

	assert.doesNotMatch(toggleSource, /preset-filled-primary-500/);
	assert.doesNotMatch(toggleSource, /preset-outlined-primary-800-200/);
	assert.doesNotMatch(toggleSource, /\bbg-surface-50\b/);
	assert.doesNotMatch(toggleSource, /peer-focus-visible:outline-surface-950/);

	// Verify .admin-shell scopes color-scheme: dark
	assert.match(adminLayoutSource, /\.admin-shell\s*\{[^}]*color-scheme:\s*dark;/s);

	// Verify clean Svelte 5 runes compilation for both client and server targets
	for (const generate of /** @type {const} */ (['client', 'server'])) {
		const result = compile(toggleSource, {
			filename: 'Toggle.svelte',
			generate
		});
		assert.ok(result.js.code.length > 0, `Toggle.svelte ${generate} output should be non-empty`);
		assert.deepEqual(result.warnings, [], `Toggle.svelte ${generate} warnings should be empty`);
		assert.equal(
			result.metadata.runes,
			true,
			`Toggle.svelte ${generate} should compile in runes mode`
		);
	}
});

test('Toggle achieves >= 3.0:1 non-text contrast for checked, unchecked, and :focus-visible states across light cards, dark cards, and .admin-shell', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-toggle-contrast-test-'));
	/** @type {Record<string, string>} */
	const clientVirtuals = {
		'virtual:ToggleContrastHarness.svelte': `
			<script>
				import '/src/app.css';
				import Toggle from '/src/lib/components/ui/Toggle.svelte';
				import AdminLayout from '/src/routes/admin/+layout.svelte';
			</script>

			<div class="app-shell">
				<main class="space-y-8 p-6">
					<section id="light-card-50" class="bg-surface-50 text-surface-950 space-y-4 border-2 p-6">
						<h2 class="text-lg font-bold">Light Card (surface-50)</h2>
						<div class="flex flex-wrap items-center gap-6">
							<button id="before-light-50-checked" type="button" class="sr-only">Before</button>
							<Toggle id="light-50-checked" checked={true} label="Checked on surface-50" />
							<button id="before-light-50-unchecked" type="button" class="sr-only">Before</button>
							<Toggle id="light-50-unchecked" checked={false} label="Unchecked on surface-50" />
							<Toggle id="light-50-disabled" checked={true} disabled={true} label="Disabled on surface-50" />
						</div>
					</section>

					<section id="light-card-100" class="bg-surface-100 text-surface-950 space-y-4 border-2 p-6">
						<h2 class="text-lg font-bold">Light Card (surface-100)</h2>
						<div class="flex flex-wrap items-center gap-6">
							<button id="before-light-100-checked" type="button" class="sr-only">Before</button>
							<Toggle id="light-100-checked" checked={true} label="Checked on surface-100" />
							<button id="before-light-100-unchecked" type="button" class="sr-only">Before</button>
							<Toggle id="light-100-unchecked" checked={false} label="Unchecked on surface-100" />
						</div>
					</section>

					<section id="dark-card-900" class="bg-surface-900 text-surface-50 space-y-4 border-2 p-6">
						<h2 class="text-lg font-bold">Dark Card (surface-900)</h2>
						<div class="flex flex-wrap items-center gap-6">
							<button id="before-dark-900-checked" type="button" class="sr-only">Before</button>
							<Toggle id="dark-900-checked" checked={true} label="Checked on surface-900" />
							<button id="before-dark-900-unchecked" type="button" class="sr-only">Before</button>
							<Toggle id="dark-900-unchecked" checked={false} label="Unchecked on surface-900" />
						</div>
					</section>

					<section id="dark-card-950" class="bg-surface-950 text-surface-50 space-y-4 border-2 p-6">
						<h2 class="text-lg font-bold">Dark Card (surface-950)</h2>
						<div class="flex flex-wrap items-center gap-6">
							<button id="before-dark-950-checked" type="button" class="sr-only">Before</button>
							<Toggle id="dark-950-checked" checked={true} label="Checked on surface-950" />
							<button id="before-dark-950-unchecked" type="button" class="sr-only">Before</button>
							<Toggle id="dark-950-unchecked" checked={false} label="Unchecked on surface-950" />
						</div>
					</section>

					<div id="admin-fixture" class="p-4">
						<AdminLayout>
							<section class="space-y-4 p-6">
								<h2 class="text-lg font-bold">Admin Shell (fixed bg-surface-950)</h2>
								<div class="flex flex-wrap items-center gap-6">
									<button id="before-admin-checked" type="button" class="sr-only">Before</button>
									<Toggle id="admin-checked" checked={true} label="Phone visible" />
									<button id="before-admin-unchecked" type="button" class="sr-only">Before</button>
									<Toggle id="admin-unchecked" checked={false} label="Address visible" />
									<Toggle id="admin-disabled" checked={false} disabled={true} label="Disabled admin toggle" />
								</div>
								<section id="admin-static-preview" class="bg-surface-50 text-surface-950 p-4">
									<div class="keep-radius inline-block">
										<div class="preview-inner p-2" style="border-radius: 8px;">
											Static white email preview block
										</div>
									</div>
								</section>
							</section>
						</AdminLayout>
					</div>
				</main>
			</div>
		`,
		'virtual:toggle-contrast-entry': `
			import { mount } from 'svelte';
			import Harness from 'virtual:ToggleContrastHarness.svelte';
			mount(Harness, {
				target: document.getElementById('app')
			});
			window.__TOGGLE_CONTRAST_MOUNTED = true;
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
					name: 'toggle-contrast-virtuals',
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
					input: 'virtual:toggle-contrast-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'toggle-contrast.js',
						assetFileNames: 'toggle-contrast.[ext]'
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

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(
					`<!doctype html><html data-theme="3fp"><head><link rel="stylesheet" href="/toggle-contrast.css" /><style>*, *::before, *::after { transition: none !important; animation: none !important; }</style></head><body><div id="app"></div><script type="module" src="/toggle-contrast.js"></script></body></html>`
				);
				return;
			}
			if (url.pathname === '/toggle-contrast.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/toggle-contrast.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(cssAsset.source);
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

		const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Reflect.get(window, '__TOGGLE_CONTRAST_MOUNTED') === true);

		/**
		 * @param {string} inputId
		 * @param {string} beforeButtonId
		 */
		async function inspectToggle(inputId, beforeButtonId) {
			// Focus the preceding button and Tab onto the toggle input to trigger real :focus-visible
			await page.locator(`#${beforeButtonId}`).focus();
			await page.keyboard.press('Tab');

			return page.evaluate((id) => {
				const input = document.getElementById(id);
				if (!(input instanceof HTMLInputElement)) {
					throw new Error(`Missing input #${id}`);
				}
				const label = input.closest('label');
				const track = label?.querySelector('span[aria-hidden="true"]');
				const thumb = track?.querySelector('span');
				if (!label || !track || !thumb) {
					throw new Error(`Missing toggle structure for #${id}`);
				}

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
					let current = node.parentElement;
					while (current) {
						const bg = getComputedStyle(current).backgroundColor;
						if (bg && bg !== 'transparent' && toRgba(bg)[3] > 0.01) {
							return bg;
						}
						current = current.parentElement;
					}
					return getComputedStyle(document.documentElement).backgroundColor;
				};

				const containerBg = effectiveBackgroundColor(track);
				const containerRgba = toRgba(containerBg);
				const trackStyle = getComputedStyle(track);
				const thumbStyle = getComputedStyle(thumb);

				const trackBgRgba = compositeOver(toRgba(trackStyle.backgroundColor), containerRgba);
				const trackBorderRgba = compositeOver(toRgba(trackStyle.borderTopColor), containerRgba);
				const thumbBgRgba = compositeOver(toRgba(thumbStyle.backgroundColor), trackBgRgba);
				const focusOutlineRgba = compositeOver(toRgba(trackStyle.outlineColor), containerRgba);

				const trackRect = track.getBoundingClientRect();
				const thumbRect = thumb.getBoundingClientRect();

				return {
					checked: input.checked,
					isFocused: document.activeElement === input,
					matchesFocusVisible: input.matches(':focus-visible'),
					containerBg,
					trackBg: trackStyle.backgroundColor,
					trackBorderColor: trackStyle.borderTopColor,
					trackBorderWidth: trackStyle.borderTopWidth,
					trackBorderRadius: parseFloat(trackStyle.borderTopLeftRadius),
					thumbBg: thumbStyle.backgroundColor,
					thumbBorderRadius: parseFloat(thumbStyle.borderTopLeftRadius),
					outlineStyle: trackStyle.outlineStyle,
					outlineWidth: trackStyle.outlineWidth,
					outlineOffset: trackStyle.outlineOffset,
					outlineColor: trackStyle.outlineColor,
					thumbVsTrackContrast: contrastRatio(thumbBgRgba, trackBgRgba),
					trackBorderVsContainerContrast: contrastRatio(trackBorderRgba, containerRgba),
					focusOutlineVsContainerContrast: contrastRatio(focusOutlineRgba, containerRgba),
					trackWidth: Math.round(trackRect.width),
					trackHeight: Math.round(trackRect.height),
					thumbWidth: Math.round(thumbRect.width),
					thumbHeight: Math.round(thumbRect.height),
					thumbInsideTrack:
						thumbRect.left >= trackRect.left + 2 &&
						thumbRect.right <= trackRect.right - 2 &&
						thumbRect.top >= trackRect.top + 2 &&
						thumbRect.bottom <= trackRect.bottom - 2
				};
			}, inputId);
		}

		const scenarios = [
			{
				theme: 'light',
				checks: [
					{
						label: 'Light card (surface-50) checked',
						id: 'light-50-checked',
						before: 'before-light-50-checked'
					},
					{
						label: 'Light card (surface-50) unchecked',
						id: 'light-50-unchecked',
						before: 'before-light-50-unchecked'
					},
					{
						label: 'Light card (surface-100) checked',
						id: 'light-100-checked',
						before: 'before-light-100-checked'
					},
					{
						label: 'Light card (surface-100) unchecked',
						id: 'light-100-unchecked',
						before: 'before-light-100-unchecked'
					},
					{
						label: 'Admin shell (light mode) checked',
						id: 'admin-checked',
						before: 'before-admin-checked'
					},
					{
						label: 'Admin shell (light mode) unchecked',
						id: 'admin-unchecked',
						before: 'before-admin-unchecked'
					}
				]
			},
			{
				theme: 'dark',
				checks: [
					{
						label: 'Dark card (surface-900) checked',
						id: 'dark-900-checked',
						before: 'before-dark-900-checked'
					},
					{
						label: 'Dark card (surface-900) unchecked',
						id: 'dark-900-unchecked',
						before: 'before-dark-900-unchecked'
					},
					{
						label: 'Dark card (surface-950) checked',
						id: 'dark-950-checked',
						before: 'before-dark-950-checked'
					},
					{
						label: 'Dark card (surface-950) unchecked',
						id: 'dark-950-unchecked',
						before: 'before-dark-950-unchecked'
					},
					{
						label: 'Admin shell (dark mode) checked',
						id: 'admin-checked',
						before: 'before-admin-checked'
					},
					{
						label: 'Admin shell (dark mode) unchecked',
						id: 'admin-unchecked',
						before: 'before-admin-unchecked'
					}
				]
			}
		];

		for (const scenario of scenarios) {
			await page.evaluate(async (mode) => {
				document.documentElement.classList.toggle('dark', mode === 'dark');
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			}, scenario.theme);

			for (const check of scenario.checks) {
				const metrics = await inspectToggle(check.id, check.before);

				assert.equal(metrics.isFocused, true, `${check.label} should receive keyboard focus`);
				assert.equal(
					metrics.matchesFocusVisible,
					true,
					`${check.label} should match :focus-visible`
				);
				assert.equal(metrics.trackWidth, 44, `${check.label} track width should remain 44px`);
				assert.equal(metrics.trackHeight, 24, `${check.label} track height should remain 24px`);
				assert.equal(metrics.thumbWidth, 16, `${check.label} thumb width should be 16px`);
				assert.equal(metrics.thumbHeight, 16, `${check.label} thumb height should be 16px`);
				assert.equal(
					metrics.thumbInsideTrack,
					true,
					`${check.label} thumb should fit inside 2px track border`
				);
				assert.equal(metrics.trackBorderWidth, '2px', `${check.label} track border should be 2px`);
				assert.ok(
					metrics.trackBorderRadius >= 9999,
					`${check.label} track should keep .rounded-full`
				);
				assert.ok(
					metrics.thumbBorderRadius >= 9999,
					`${check.label} thumb should keep .rounded-full`
				);

				assert.ok(
					metrics.thumbVsTrackContrast >= 3.0,
					`${check.label} thumb vs track contrast should be >= 3.0:1, got ${metrics.thumbVsTrackContrast.toFixed(2)} (${metrics.thumbBg} on ${metrics.trackBg})`
				);
				assert.ok(
					metrics.trackBorderVsContainerContrast >= 3.0,
					`${check.label} track border vs container contrast should be >= 3.0:1, got ${metrics.trackBorderVsContainerContrast.toFixed(2)} (${metrics.trackBorderColor} on ${metrics.containerBg})`
				);
				assert.notEqual(
					metrics.outlineStyle,
					'none',
					`${check.label} focus outline should be visible`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`${check.label} focus outline width should be 2px`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`${check.label} focus outline offset should be 2px`
				);
				assert.ok(
					metrics.focusOutlineVsContainerContrast >= 3.0,
					`${check.label} focus outline vs container contrast should be >= 3.0:1, got ${metrics.focusOutlineVsContainerContrast.toFixed(2)} (${metrics.outlineColor} on ${metrics.containerBg})`
				);
			}

			// Verify disabled Toggle preserves opacity-50 and cursor-not-allowed
			for (const disabledId of ['light-50-disabled', 'admin-disabled']) {
				const disabledMetrics = await page.evaluate((id) => {
					const input = document.getElementById(id);
					const label = input?.closest('label');
					if (!label) throw new Error(`Missing disabled label for #${id}`);
					const style = getComputedStyle(label);
					return { opacity: style.opacity, cursor: style.cursor };
				}, disabledId);
				assert.equal(disabledMetrics.opacity, '0.5', `#${disabledId} should preserve opacity-50`);
				assert.equal(
					disabledMetrics.cursor,
					'not-allowed',
					`#${disabledId} should preserve cursor-not-allowed`
				);
			}

			// Verify static white .keep-radius preview block inside .admin-shell is unaffected by color-scheme: dark
			const previewMetrics = await page.evaluate(() => {
				const section = document.getElementById('admin-static-preview');
				if (!section) throw new Error('Missing #admin-static-preview');
				const style = getComputedStyle(section);
				const inner = section.querySelector('.preview-inner');
				const innerStyle = inner ? getComputedStyle(inner) : null;

				const canvas = document.createElement('canvas');
				canvas.width = 1;
				canvas.height = 1;
				const ctx = canvas.getContext('2d', { willReadFrequently: true });
				if (!ctx) throw new Error('Could not acquire 2d canvas context');
				const toRgb = (cssColor) => {
					ctx.clearRect(0, 0, 1, 1);
					ctx.fillStyle = cssColor;
					ctx.fillRect(0, 0, 1, 1);
					const data = ctx.getImageData(0, 0, 1, 1).data;
					return [data[0], data[1], data[2]];
				};

				return {
					bgRgb: toRgb(style.backgroundColor),
					fgRgb: toRgb(style.color),
					innerRadius: innerStyle ? parseFloat(innerStyle.borderTopLeftRadius) : 0
				};
			});
			assert.deepEqual(previewMetrics.bgRgb, [255, 255, 255]);
			assert.deepEqual(previewMetrics.fgRgb, [17, 17, 17]);
			assert.ok(
				previewMetrics.innerRadius > 0,
				'.keep-radius preview block should keep its border-radius'
			);

			const screenshotDir = process.env.TOGGLE_CONTRAST_SCREENSHOT_DIR;
			if (screenshotDir) {
				mkdirSync(screenshotDir, { recursive: true });
				// Focus the admin checked toggle in light mode (and dark-900 checked in dark mode) for visual verification
				if (scenario.theme === 'light') {
					await page.locator('#before-admin-checked').focus();
					await page.keyboard.press('Tab');
				} else {
					await page.locator('#before-dark-900-checked').focus();
					await page.keyboard.press('Tab');
				}
				await page.screenshot({
					path: join(screenshotDir, `toggle-contrast-${scenario.theme}.png`),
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
