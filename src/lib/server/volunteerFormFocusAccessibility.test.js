import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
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

/**
 * Compute relative luminance per WCAG 2.1.
 *
 * @param {[number, number, number]} rgb
 * @returns {number}
 */
function relativeLuminance([r, g, b]) {
	const [sr, sg, sb] = [r, g, b].map((channel) => {
		const s = channel / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
}

/**
 * Compute WCAG contrast ratio between two RGB colors.
 *
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 * @returns {number}
 */
function contrastRatio(a, b) {
	const l1 = relativeLuminance(a);
	const l2 = relativeLuminance(b);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

test('volunteer contact and custom question controls show 2px high-contrast focus-visible outlines in standard and forced-colors modes and expose valid ARIA error and label bindings', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-volunteer-focus-test-'));
	/** @type {Record<string, string>} */
	const clientVirtuals = {
		'virtual:VolunteerFocusHarness.svelte': `
			<script>
				import '/src/app.css';
				import VolunteerContactFields from '/src/lib/components/volunteer/VolunteerContactFields.svelte';
				import VolunteerQuestionFields from '/src/lib/components/volunteer/VolunteerQuestionFields.svelte';

				let { contactValues, phoneError, questions, questionValues, questionErrors } = $props();
			</script>

			<div class="app-shell">
				<main class="bg-secondary-500 text-surface-50 p-6">
					<button id="focus-anchor" type="button" class="btn preset-filled-primary-500 mb-4">
						Start focus anchor
					</button>
					<section id="volunteer-contact-fixture" class="mb-6">
						<VolunteerContactFields
							values={contactValues}
							phoneRequired={true}
							{phoneError}
							onChange={() => {}}
						/>
					</section>
					<section id="volunteer-questions-fixture">
						<VolunteerQuestionFields
							{questions}
							values={questionValues}
							errors={questionErrors}
							onChange={() => {}}
						/>
					</section>
				</main>
			</div>
		`,
		'virtual:volunteer-focus-entry': `
			import { mount } from 'svelte';
			import Harness from 'virtual:VolunteerFocusHarness.svelte';
			mount(Harness, {
				target: document.getElementById('app'),
				props: window.__VOLUNTEER_FOCUS_DATA
			});
			window.__VOLUNTEER_FOCUS_MOUNTED = true;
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
					name: 'volunteer-focus-virtuals',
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
					input: 'virtual:volunteer-focus-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'volunteer-focus-client.js',
						assetFileNames: 'volunteer-focus-client.[ext]'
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

		const harnessData = {
			contactValues: {
				volunteerName: 'Alex Rider',
				volunteerEmail: 'alex@example.org',
				volunteerPhone: ''
			},
			phoneError: 'Mobile phone is required for text updates.',
			questions: [
				{
					id: 'q-text',
					label: 'T-shirt size',
					field_type: 'text',
					is_required: true
				},
				{
					id: 'q-number',
					label: 'Years volunteering',
					field_type: 'number',
					is_required: false
				},
				{
					id: 'q-select',
					label: 'Preferred station',
					field_type: 'select',
					is_required: true,
					options: ['Check-in', 'Bike rack', 'Checkout']
				},
				{
					id: 'q-textarea',
					label: 'Accessibility notes',
					field_type: 'textarea',
					is_required: true
				},
				{
					id: 'q-checkbox',
					label: 'Safety waiver',
					field_type: 'checkbox',
					is_required: true,
					help_text: 'Please confirm you read the safety briefing.'
				},
				{
					id: 'q-multi',
					label: 'Equipment you can bring',
					field_type: 'multiselect',
					is_required: true,
					options: ['Pump', 'Work stand']
				}
			],
			questionValues: {},
			questionErrors: {
				'q-text': 'Please enter your T-shirt size.',
				'q-number': 'Please enter a valid number.',
				'q-select': 'Please choose a preferred station.',
				'q-textarea': 'Please provide notes.',
				'q-checkbox': 'Please accept the safety waiver.',
				'q-multi': 'Select at least one equipment item.'
			}
		};

		const html = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<link rel="stylesheet" href="/volunteer-focus-client.css" />
	</head>
	<body>
		<div id="app"></div>
		<script>window.__VOLUNTEER_FOCUS_DATA = ${JSON.stringify(harnessData)};</script>
		<script type="module" src="/volunteer-focus-client.js"></script>
	</body>
</html>`;

		server = createHttpServer((req, res) => {
			if (req.url === '/volunteer-focus-client.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (req.url === '/volunteer-focus-client.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(
					typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source)
				);
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(html);
		});

		await new Promise((resolveListen) => {
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined));
		});
		const address = server.address();
		assert.ok(address && typeof address === 'object', 'Expected HTTP server address');
		const origin = `http://127.0.0.1:${address.port}`;

		const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		await page.goto(origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__VOLUNTEER_FOCUS_MOUNTED)
		);

		const focusTargetSelectors = [
			'#volunteer-contact-fixture input[autocomplete="name"]',
			'#volunteer-contact-fixture input[autocomplete="email"]',
			'#volunteer-contact-fixture input[autocomplete="tel"]',
			'#volunteer-contact-fixture input[type="text"]:not([autocomplete])',
			'#volunteer-contact-fixture input[type="tel"]:not([autocomplete])',
			'#question-input-q-text',
			'#question-input-q-number',
			'#question-input-q-select',
			'#question-input-q-textarea'
		];

		/**
		 * Tab through the harness and collect focus-visible style metrics for each control.
		 *
		 * @param {boolean} forcedColors
		 */
		async function collectTabFocusMetrics(forcedColors) {
			await page.emulateMedia({ forcedColors: forcedColors ? 'active' : 'none' });
			await page.locator('#focus-anchor').focus();

			/** @type {Array<{selector: string, matchesFocusVisible: boolean, outlineStyle: string, outlineWidth: string, outlineColor: string, backgroundColor: string, outlineRgb: [number, number, number] | null, backgroundRgb: [number, number, number] | null}>} */
			const results = [];
			for (const selector of focusTargetSelectors) {
				await page.keyboard.press('Tab');
				const metrics = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					if (!(el instanceof HTMLElement)) return null;
					const style = getComputedStyle(el);
					const canvas = document.createElement('canvas');
					canvas.width = 1;
					canvas.height = 1;
					const ctx = canvas.getContext('2d');
					/**
					 * @param {string} color
					 * @returns {[number, number, number] | null}
					 */
					const toRgb = (color) => {
						if (!ctx) return null;
						ctx.clearRect(0, 0, 1, 1);
						ctx.fillStyle = color;
						ctx.fillRect(0, 0, 1, 1);
						const data = ctx.getImageData(0, 0, 1, 1).data;
						return [data[0], data[1], data[2]];
					};
					return {
						isActive: document.activeElement === el,
						matchesFocusVisible: el.matches(':focus-visible'),
						outlineStyle: style.outlineStyle,
						outlineWidth: style.outlineWidth,
						outlineColor: style.outlineColor,
						backgroundColor: style.backgroundColor,
						outlineRgb: toRgb(style.outlineColor),
						backgroundRgb: toRgb(style.backgroundColor)
					};
				}, selector);
				assert.ok(metrics, `Expected element ${selector} to exist`);
				assert.equal(metrics.isActive, true, `Expected Tab to focus ${selector}`);
				results.push({
					selector,
					matchesFocusVisible: metrics.matchesFocusVisible,
					outlineStyle: metrics.outlineStyle,
					outlineWidth: metrics.outlineWidth,
					outlineColor: metrics.outlineColor,
					backgroundColor: metrics.backgroundColor,
					outlineRgb: metrics.outlineRgb,
					backgroundRgb: metrics.backgroundRgb
				});
			}
			return results;
		}

		// 1. Standard mode: every contact input and custom question text/number/select/textarea has 2px solid high-contrast outline
		const standardMetrics = await collectTabFocusMetrics(false);
		for (const item of standardMetrics) {
			assert.equal(item.matchesFocusVisible, true, `Expected :focus-visible on ${item.selector}`);
			assert.equal(item.outlineStyle, 'solid', `Expected solid outline on ${item.selector}`);
			assert.equal(item.outlineWidth, '2px', `Expected 2px outline on ${item.selector}`);
			assert.ok(
				item.outlineRgb && item.backgroundRgb,
				`Expected parseable RGB colors for ${item.selector}`
			);
			const ratio = contrastRatio(item.outlineRgb, item.backgroundRgb);
			assert.ok(
				ratio >= 3,
				`Expected >= 3:1 focus outline contrast on ${item.selector}, got ${ratio.toFixed(2)}:1 (${item.outlineColor} vs ${item.backgroundColor})`
			);
		}

		// 2. Forced-colors mode: every control retains a 2px solid outline
		const forcedMetrics = await collectTabFocusMetrics(true);
		for (const item of forcedMetrics) {
			assert.equal(
				item.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors mode on ${item.selector}`
			);
			assert.equal(
				item.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors mode on ${item.selector}`
			);
			assert.equal(
				item.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors mode on ${item.selector}`
			);
		}

		await page.emulateMedia({ forcedColors: 'none' });

		// 3. Checkbox custom question binds to exactly one <label> and preserves prompt + agreement text
		const checkboxA11y = await page.evaluate(() => {
			const input = document.getElementById('question-input-q-checkbox');
			if (!(input instanceof HTMLInputElement)) return null;
			const labelledBy = (input.getAttribute('aria-labelledby') || '')
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			const labelTexts = labelledBy.map(
				(id) => document.getElementById(id)?.textContent?.replace(/\s+/g, ' ').trim() || ''
			);
			const describedById = input.getAttribute('aria-describedby') || '';
			const errorEl = describedById ? document.getElementById(describedById) : null;
			return {
				labelCount: input.labels?.length ?? 0,
				labelledBy,
				labelTexts,
				ariaInvalid: input.getAttribute('aria-invalid'),
				describedById,
				errorRole: errorEl?.getAttribute('role') ?? null,
				errorText: errorEl?.textContent?.trim() ?? ''
			};
		});
		assert.ok(checkboxA11y, 'Expected checkbox question input');
		assert.equal(checkboxA11y.labelCount, 1, 'Expected checkbox to bind to exactly one <label>');
		assert.equal(checkboxA11y.labelledBy.length, 2);
		assert.match(checkboxA11y.labelTexts[0], /Safety waiver/);
		assert.equal(checkboxA11y.labelTexts[1], 'I agree');
		assert.equal(checkboxA11y.ariaInvalid, 'true');
		assert.equal(checkboxA11y.describedById, 'question-error-q-checkbox');
		assert.equal(checkboxA11y.errorRole, 'alert');
		assert.equal(checkboxA11y.errorText, 'Please accept the safety waiver.');

		// 4. Multiselect fieldset links aria-describedby and checkboxes expose aria-invalid and aria-describedby -> role="alert"
		const multiselectA11y = await page.evaluate(() => {
			const fieldset = document.getElementById('question-input-q-multi');
			if (!fieldset) return null;
			const errorId = fieldset.getAttribute('aria-describedby') || '';
			const errorEl = errorId ? document.getElementById(errorId) : null;
			const checkboxes = Array.from(fieldset.querySelectorAll('input[type="checkbox"]')).map(
				(cb) => ({
					ariaInvalid: cb.getAttribute('aria-invalid'),
					ariaDescribedBy: cb.getAttribute('aria-describedby')
				})
			);
			return {
				errorId,
				errorRole: errorEl?.getAttribute('role') ?? null,
				errorText: errorEl?.textContent?.trim() ?? '',
				checkboxes
			};
		});
		assert.ok(multiselectA11y, 'Expected multiselect fieldset');
		assert.equal(multiselectA11y.errorId, 'question-error-q-multi');
		assert.equal(multiselectA11y.errorRole, 'alert');
		assert.equal(multiselectA11y.errorText, 'Select at least one equipment item.');
		assert.equal(multiselectA11y.checkboxes.length, 2);
		for (const cb of multiselectA11y.checkboxes) {
			assert.equal(cb.ariaInvalid, 'true');
			assert.equal(cb.ariaDescribedBy, 'question-error-q-multi');
		}

		await page.close();
	} finally {
		if (server) {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server?.close(() => resolveClose(undefined)));
		}
		await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});
