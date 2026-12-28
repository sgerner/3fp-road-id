import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000001';

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return readFileSync(join(ROOT_DIR, relativePath), 'utf8');
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string; close: () => Promise<void> } | null} */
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
			'/tmp/pw-browsers',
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
		const executablePath = candidates.find(
			(candidate) => Boolean(candidate) && existsSync(candidate)
		);
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'admin-ride-import-guard-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/forms': `
			export function enhance(formElement, submit = () => {}) {
				async function handleSubmit(event) {
					event.preventDefault();
					const actionAttr =
						event.submitter?.getAttribute('formaction') ||
						formElement.getAttribute('action') ||
						window.location.href;
					const action = new URL(actionAttr, window.location.href);
					const formData = new FormData(formElement);
					const controller = new AbortController();
					let cancelled = false;
					const cancel = () => {
						cancelled = true;
					};
					const callback = await submit({
						action,
						cancel,
						controller,
						formData,
						formElement,
						submitter: event.submitter ?? null
					});
					if (cancelled) return;

					const payload = Object.fromEntries(formData.entries());
					globalThis.__POST_LOG.push({ payload });

					if (globalThis.__DEFER_NEXT_POST) {
						globalThis.__DEFER_NEXT_POST = false;
						await new Promise((resolve) => {
							globalThis.__RESOLVE_DEFERRED_POST = resolve;
						});
					}

					const result = await globalThis.__APPLY_MOCK_ACTION(payload);
					const update = async ({ reset = true } = {}) => {
						if (reset && result.type === 'success') formElement.reset();
						await globalThis.__FLUSH_MOCK_DATA();
					};
					if (typeof callback === 'function') {
						await callback({ result, update, formElement, formData, action });
					} else {
						await update();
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
		'virtual:admin-ride-import-harness.svelte.js': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RideImportPage from '/src/routes/admin/rides/import/+page.svelte';

			let activeInstance = null;
			let reactiveProps = null;

			globalThis.__POST_LOG = [];
			globalThis.__DEFER_NEXT_POST = false;
			globalThis.__RESOLVE_DEFERRED_POST = null;

			globalThis.__FLUSH_MOCK_DATA = async () => {
				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			globalThis.__APPLY_MOCK_ACTION = async (payload) => {
				const rawJson = String(payload.json || '').trim();
				const values = {
					json: rawJson,
					slugPrefix: String(payload.slugPrefix || '').trim(),
					createdByUserId: String(payload.createdByUserId || '').trim(),
					publish: payload.publish === 'on',
					dryRun: payload.dryRun === 'on'
				};
				if (!rawJson) {
					reactiveProps.form = {
						error: 'JSON is required.',
						values
					};
					return { type: 'failure', status: 400, data: reactiveProps.form };
				}
				reactiveProps.form = {
					success: true,
					values,
					result: {
						inserted: [
							{
								title: 'Saturday Morning Advocacy Ride',
								slug: (values.slugPrefix || '') + 'saturday-morning-advocacy-ride',
								sourceEventId: 'evt-101',
								imageCount: 0,
								occurrenceCount: 1
							}
						],
						skipped: 0,
						skippedExisting: [],
						skippedInvalid: [],
						reason: values.dryRun ? 'Dry run complete (no records written).' : ''
					}
				};
				return { type: 'success', status: 200, data: reactiveProps.form };
			};

			globalThis.__mountRideImportPage = async ({ initialValues }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				globalThis.__POST_LOG = [];
				globalThis.__DEFER_NEXT_POST = false;
				globalThis.__RESOLVE_DEFERRED_POST = null;

				const nextProps = $state({
					data: { initialValues },
					form: null
				});
				reactiveProps = nextProps;

				flushSync(() => {
					activeInstance = mount(RideImportPage, {
						target: appTarget,
						props: reactiveProps
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__RIDE_IMPORT_HARNESS_READY = true;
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
				name: 'admin-ride-import-guard-virtuals',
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
				input: 'virtual:admin-ride-import-harness.svelte.js',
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
	<link rel="icon" href="data:," />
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
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		async close() {
			server.closeAllConnections?.();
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

/**
 * @param {import('playwright').Page} page
 */
async function getPostLog(page) {
	return page.evaluate(
		() =>
			/** @type {Array<{ payload: Record<string, string> }>} */ (
				Reflect.get(globalThis, '__POST_LOG')
			)
	);
}

/**
 * @param {import('playwright').Page} page
 * @param {string} label
 */
async function assertCancelFocused(page, label) {
	await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Cancel', null, {
		timeout: 5_000
	});
	const focusedText = await page.evaluate(() => document.activeElement?.textContent?.trim());
	assert.equal(focusedText, 'Cancel', `${label}: expected initial focus on Cancel button`);
}

test('admin ride import server load defaults to non-mutating dry run with publish disabled', async () => {
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (
				specifier === '#lib/server/admin' ||
				specifier === '#lib/server/supabaseClient' ||
				specifier === '#lib/server/ride-imports'
			) {
				return {
					shortCircuit: true,
					url: `mock-ride-import:${specifier}`
				};
			}
			return nextResolve(specifier, context);
		},
		load(url, context, nextLoad) {
			if (url === 'mock-ride-import:#lib/server/admin') {
				return {
					shortCircuit: true,
					format: 'module',
					source: 'export async function requireAdmin() { return { user: { id: "admin-1" } }; }'
				};
			}
			if (url === 'mock-ride-import:#lib/server/supabaseClient') {
				return {
					shortCircuit: true,
					format: 'module',
					source: 'export function createServiceSupabaseClient() { return null; }'
				};
			}
			if (url === 'mock-ride-import:#lib/server/ride-imports') {
				return {
					shortCircuit: true,
					format: 'module',
					source: `
						export const DEFAULT_CREATED_BY_USER_ID = '${DEFAULT_USER_ID}';
						export function parseRideSeedJson(raw) { return JSON.parse(raw); }
						export async function importRideSeedData() { return { inserted: [] }; }
					`
				};
			}
			return nextLoad(url, context);
		}
	});

	try {
		const pageServerUrl = `${
			pathToFileURL(resolve(ROOT_DIR, 'src/routes/admin/rides/import/+page.server.js')).href
		}?guard-test=${Date.now()}`;
		const mod = await import(pageServerUrl);
		const loaded = await mod.load({
			cookies: {},
			url: new URL('https://3fp.org/admin/rides/import')
		});

		assert.deepEqual(loaded.initialValues, {
			json: '',
			slugPrefix: '',
			createdByUserId: DEFAULT_USER_ID,
			publish: false,
			dryRun: true
		});
	} finally {
		hooks.deregister();
	}
});

test('admin ride import safety checkbox labels declare pointer-coarse:min-h-11 touch targets', () => {
	const source = readRepoFile('src/routes/admin/rides/import/+page.svelte');
	const checkboxLabels = [...source.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)]
		.map((match) => {
			const attrs = match[1];
			const body = match[2];
			const nameMatch = body.match(/<input[^>]*type="checkbox"[^>]*name="(publish|dryRun)"[^>]*>/);
			if (!nameMatch) return null;
			const classMatch = attrs.match(/\bclass="([^"]*)"/);
			return {
				name: nameMatch[1],
				classes: new Set((classMatch?.[1] || '').trim().split(/\s+/).filter(Boolean))
			};
		})
		.filter((entry) => entry !== null);

	assert.equal(checkboxLabels.length, 2, 'Expected both publish and dryRun checkbox labels');
	for (const { name, classes } of checkboxLabels) {
		assert.ok(
			classes.has('pointer-coarse:min-h-11'),
			`Checkbox label for "${name}" must include pointer-coarse:min-h-11`
		);
	}
});

test('admin ride import gates non-dry-run click and Enter submits behind ConfirmDialog, passes dry runs and empty JSON through, restores focus on cancel, and locks busy state', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
	try {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/admin/rides/import`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__RIDE_IMPORT_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountRideImportPage');
				await fn(payload);
			},
			{
				initialValues: {
					json: '',
					slugPrefix: '',
					createdByUserId: DEFAULT_USER_ID,
					publish: false,
					dryRun: true
				}
			}
		);

		const publishCheckbox = page.locator('input[name="publish"]');
		const dryRunCheckbox = page.locator('input[name="dryRun"]');
		const slugPrefixInput = page.locator('input[name="slugPrefix"]');
		const createdByInput = page.locator('input[name="createdByUserId"]');
		const jsonTextarea = page.locator('textarea[name="json"]');
		const submitBtn = page.locator('form button[type="submit"]');
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');

		// Safe initial defaults
		assert.equal(await publishCheckbox.isChecked(), false, 'Publish should default to unchecked');
		assert.equal(await dryRunCheckbox.isChecked(), true, 'Dry run should default to checked');

		// Verify rendered checkbox label classes
		const labelClasses = await page.evaluate(() =>
			Array.from(document.querySelectorAll('label:has(input[type="checkbox"])')).map((el) =>
				el.className.split(/\s+/).filter(Boolean)
			)
		);
		assert.equal(labelClasses.length, 2);
		for (const classes of labelClasses) {
			assert.ok(
				classes.includes('pointer-coarse:min-h-11'),
				'Rendered checkbox label must include pointer-coarse:min-h-11'
			);
		}

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/ride-import-default-dry-run.png' });
		}

		// 1. Dry-run pass-through: submits immediately without ConfirmDialog
		await jsonTextarea.fill('[{"title":"Test Ride"}]');
		await submitBtn.click();
		await page.locator('#import-result-heading').waitFor();
		assert.equal(await confirmDialog.count(), 0, 'Dry run must not open ConfirmDialog');
		const postLogAfterDryRun = await getPostLog(page);
		assert.equal(postLogAfterDryRun.length, 1);
		assert.equal(postLogAfterDryRun[0].payload.dryRun, 'on');
		await submitBtn.and(page.locator(':enabled')).waitFor();
		assert.equal(
			await dryRunCheckbox.isChecked(),
			true,
			'Dry run must stay checked after a preview'
		);
		assert.equal(await createdByInput.inputValue(), DEFAULT_USER_ID);

		// 2. Empty JSON pass-through even when dryRun is unchecked -> server returns "JSON is required."
		await dryRunCheckbox.uncheck();
		await jsonTextarea.fill('   ');
		await submitBtn.click();
		await page.getByText('JSON is required.').waitFor();
		assert.equal(await confirmDialog.count(), 0, 'Empty JSON must skip ConfirmDialog');
		assert.equal((await getPostLog(page)).length, 2);

		// 3. Non-dry-run click submit with publish=false -> ConfirmDialog opens in warning tone
		await slugPrefixInput.fill('apr-2026-');
		await createdByInput.fill('admin-user-42');
		await jsonTextarea.fill('[{"title":"Draft Ride"}]');
		await submitBtn.click();

		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			2,
			'Live draft import must not POST before confirm'
		);
		await assertCancelFocused(page, 'live draft import');

		const draftDialogText = (await confirmDialog.textContent()) || '';
		assert.match(draftDialogText, /Import rides as drafts\?/);
		assert.match(draftDialogText, /Save as drafts \(unpublished\)/);
		assert.match(draftDialogText, /apr-2026-/);
		assert.match(draftDialogText, /admin-user-42/);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__icon--warning').count(),
			1,
			'Draft live import should use warning tone'
		);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			0,
			'Draft live import must not use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/ride-import-confirm-warning.png' });
		}

		// Dismiss via Cancel -> zero new POSTs, focus restored to submit button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 2);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Import Rides',
			'Cancel should restore focus to Import Rides submit button'
		);

		// Dismiss via Escape -> zero new POSTs, focus restored to submit button
		await submitBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 2);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Import Rides',
			'Escape should restore focus to Import Rides submit button'
		);

		// Dismiss via backdrop click -> zero new POSTs, focus restored to submit button
		await submitBtn.click();
		await confirmDialog.waitFor();
		await page.mouse.click(8, 8);
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 2);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Import Rides',
			'Backdrop click should restore focus to Import Rides submit button'
		);

		// 4. Non-dry-run Enter-key submit with publish=true -> ConfirmDialog opens in danger tone
		await publishCheckbox.check();
		await slugPrefixInput.focus();
		await page.keyboard.press('Enter');

		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			2,
			'Enter-key live publish submit must not POST before confirm'
		);
		await assertCancelFocused(page, 'live publish Enter submit');

		const publishDialogText = (await confirmDialog.textContent()) || '';
		assert.match(publishDialogText, /Import and publish rides\?/);
		assert.match(publishDialogText, /Publish immediately/);
		assert.match(publishDialogText, /apr-2026-/);
		assert.match(publishDialogText, /admin-user-42/);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Publish live import should use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/ride-import-confirm-danger.png' });
		}

		// Cancel from Enter-triggered dialog restores focus to submit button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Import Rides',
			'Cancel after Enter submit should restore focus to Import Rides submit button'
		);

		// 5. Confirm with deferred POST -> busy lock blocks dismissal until completion, then clears one-shot flag
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_POST', true);
		});
		await submitBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Import and publish' }).click();

		const busyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await busyBtn.waitFor();
		assert.equal(await busyBtn.isDisabled(), true);
		assert.match((await busyBtn.textContent()) || '', /Importing…/);
		assert.equal(await confirmDialog.locator('button', { hasText: 'Cancel' }).isDisabled(), true);
		assert.equal(
			await confirmDialog.locator('button[aria-label="Close confirmation dialog"]').isDisabled(),
			true
		);

		// Escape and backdrop click are blocked while busy
		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(
			await confirmDialog.count(),
			1,
			'ConfirmDialog must stay open while live import is running'
		);

		// Resolve deferred POST -> dialog closes and POST was recorded
		await page.evaluate(() => {
			const resolvePost = Reflect.get(globalThis, '__RESOLVE_DEFERRED_POST');
			resolvePost?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfterConfirm = await getPostLog(page);
		assert.equal(postLogAfterConfirm.length, 3);
		assert.equal(postLogAfterConfirm[2].payload.publish, 'on');
		assert.equal(postLogAfterConfirm[2].payload.dryRun, undefined);
		assert.equal(postLogAfterConfirm[2].payload.slugPrefix, 'apr-2026-');
		assert.equal(postLogAfterConfirm[2].payload.createdByUserId, 'admin-user-42');

		// One-shot confirmation flag must be cleared so a subsequent non-dry-run submit re-opens ConfirmDialog
		await submitBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			3,
			'Subsequent non-dry-run submit must require confirmation again'
		);
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		assert.deepEqual(pageErrors, [], 'Expected zero uncaught page errors');
	} finally {
		await context.close();
	}
});
