import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

/** @type {{ origin: string, close: () => Promise<void> } | null} */
let modalHarness = null;
/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

async function startModalViteHarness() {
	const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-modal-dialog-vite-'));
	const virtualModules = {
		'virtual:ShareHarness.svelte': `
			<script>
				import ShareButton from '#lib/components/ui/ShareButton.svelte';
				let mounted = $state(true);
				if (typeof window !== 'undefined') {
					window.__UNMOUNT_SHARE = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<header class="mx-auto max-w-xl space-y-4">
					<p class="text-xs tracking-widest uppercase opacity-60">3 Feet Please</p>
					<h1 class="text-2xl font-bold">Ghost Bikes</h1>
					<p class="text-sm opacity-80">
						Scrollable article fixture to verify dialog scroll lock and backdrop dismissal.
					</p>
					{#if mounted}
						<ShareButton
							title="Ghost Bikes"
							text="Memorial bicycles honoring riders lost on our streets."
							url="https://3fp.org/learn/ghost-bikes?ref=test#top"
							kind="article"
						/>
					{/if}
				</header>
			</div>
		`,
		'virtual:ArtworkHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import ArtworkStudioModal from '#lib/components/ai/ArtworkStudioModal.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let mounted = $state(true);
				let studioOpen = $state(false);
				let stackedMode = $state(false);
				let candidates = $state([]);
				let parentDialogEl = $state(null);
				let releaseParentLock = null;

				function openParentModal() {
					if (!releaseParentLock) {
						releaseParentLock = acquireDocumentScrollLock();
					}
					parentDialogEl?.showModal();
				}

				function closeParentModal() {
					if (parentDialogEl?.open) {
						parentDialogEl.close();
					}
					releaseParentLock?.();
					releaseParentLock = null;
				}

				onDestroy(() => {
					releaseParentLock?.();
					releaseParentLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__UNMOUNT_ARTWORK = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-xl space-y-4">
					<h1 class="text-2xl font-bold">Cover Artwork Harness</h1>
					<div class="flex flex-wrap gap-3">
						<button
							id="open-standalone-studio"
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => {
								stackedMode = false;
								studioOpen = true;
							}}
						>
							Open standalone studio
						</button>
						<button
							id="open-parent-modal"
							type="button"
							class="btn preset-tonal-surface"
							onclick={openParentModal}
						>
							Open parent modal
						</button>
					</div>

					<dialog
						bind:this={parentDialogEl}
						id="parent-modal-dialog"
						onclose={() => {
							releaseParentLock?.();
							releaseParentLock = null;
						}}
						style="margin: auto; padding: 1.25rem; background: var(--color-surface-900); color: var(--color-surface-50); border: 1px solid var(--color-surface-700);"
					>
						<div class="space-y-3">
							<h2 class="m-0 text-base font-bold">Parent modal</h2>
							<div class="flex gap-2">
								<button
									id="open-stacked-studio"
									type="button"
									class="btn preset-filled-primary-500"
									onclick={() => {
										stackedMode = true;
										studioOpen = true;
									}}
								>
									Open stacked studio
								</button>
								<button
									id="close-parent-modal"
									type="button"
									class="btn preset-tonal-surface"
									onclick={closeParentModal}
								>
									Close parent
								</button>
							</div>
						</div>
					</dialog>

					{#if mounted}
						<ArtworkStudioModal
							bind:open={studioOpen}
							bind:candidates
							target="group"
							storageBucket="group-covers"
							stacked={stackedMode}
							buildContext={() => ({ name: 'Tempe Sunset Riders', location: 'Tempe, AZ' })}
						/>
					{/if}
				</main>
			</div>
		`,
		'virtual:ConfirmHarness.svelte': `
			<script>
				import { onDestroy } from 'svelte';
				import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
				import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';

				let mounted = $state(true);
				let confirmOpen = $state(false);
				let confirmCount = $state(0);
				let cancelCount = $state(0);
				let pendingMode = $state(false);
				/** @type {(() => void) | null} */
				let resolvePending = null;
				/** @type {HTMLDialogElement | null} */
				let parentDialogEl = $state(null);
				/** @type {(() => void) | null} */
				let releaseParentLock = null;

				function openParentModal() {
					if (!releaseParentLock) {
						releaseParentLock = acquireDocumentScrollLock();
					}
					parentDialogEl?.showModal();
				}

				function closeParentModal() {
					if (parentDialogEl?.open) {
						parentDialogEl.close();
					}
					releaseParentLock?.();
					releaseParentLock = null;
				}

				async function handleConfirm() {
					confirmCount += 1;
					if (pendingMode) {
						await new Promise((resolve) => {
							resolvePending = () => resolve(undefined);
						});
					}
				}

				onDestroy(() => {
					releaseParentLock?.();
					releaseParentLock = null;
				});

				if (typeof window !== 'undefined') {
					window.__CONFIRM_STATE = () => ({
						confirmOpen,
						confirmCount,
						cancelCount
					});
					window.__RESOLVE_CONFIRM = () => {
						const fn = resolvePending;
						resolvePending = null;
						fn?.();
					};
					window.__UNMOUNT_CONFIRM = () => {
						mounted = false;
					};
				}
			</script>

			<div class="min-h-[2400px] bg-surface-950 p-6 text-surface-50">
				<main class="mx-auto max-w-xl space-y-4">
					<h1 class="text-2xl font-bold">Confirm Dialog Harness</h1>
					<div class="flex flex-wrap gap-3">
						<button
							id="open-confirm-sync"
							type="button"
							class="btn preset-filled-error-500"
							onclick={() => {
								pendingMode = false;
								confirmOpen = true;
							}}
						>
							Open confirm
						</button>
						<button
							id="open-confirm-async"
							type="button"
							class="btn preset-filled-primary-500"
							onclick={() => {
								pendingMode = true;
								confirmOpen = true;
							}}
						>
							Open async confirm
						</button>
						<button
							id="open-confirm-parent"
							type="button"
							class="btn preset-tonal-surface"
							onclick={openParentModal}
						>
							Open parent dialog
						</button>
					</div>

					<dialog
						bind:this={parentDialogEl}
						id="confirm-parent-dialog"
						onclose={() => {
							releaseParentLock?.();
							releaseParentLock = null;
						}}
						style="margin: auto; padding: 1.25rem; background: var(--color-surface-900); color: var(--color-surface-50); border: 1px solid var(--color-surface-700);"
					>
						<div class="space-y-3">
							<h2 class="m-0 text-base font-bold">Parent composer dialog</h2>
							<div class="flex gap-2">
								<button
									id="open-stacked-confirm"
									type="button"
									class="btn preset-filled-primary-500"
									onclick={() => {
										pendingMode = false;
										confirmOpen = true;
									}}
								>
									Publish now
								</button>
								<button
									id="close-confirm-parent"
									type="button"
									class="btn preset-tonal-surface"
									onclick={closeParentModal}
								>
									Close parent
								</button>
							</div>
						</div>
					</dialog>

					{#if mounted}
						<ConfirmDialog
							bind:open={confirmOpen}
							title="Delete post permanently?"
							description="This permanently removes the post and cannot be undone."
							details={[
								{ label: 'Networks', value: 'Facebook, Instagram' },
								{ label: 'Caption', value: 'Saturday morning community ride' }
							]}
							warning="Deleted posts cannot be recovered."
							confirmLabel="Delete Post"
							busyLabel="Deleting…"
							tone="danger"
							onConfirm={handleConfirm}
							onCancel={() => {
								cancelCount += 1;
							}}
						/>
					{/if}
				</main>
			</div>
		`,
		'virtual:modal-harness-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import ShareHarness from 'virtual:ShareHarness.svelte';
			import ArtworkHarness from 'virtual:ArtworkHarness.svelte';
			import ConfirmHarness from 'virtual:ConfirmHarness.svelte';

			document.documentElement.dataset.theme = '3fp';
			document.documentElement.classList.add('dark');

			const target = document.getElementById('app');
			if (window.location.pathname === '/__test/artwork') {
				mount(ArtworkHarness, { target });
			} else if (window.location.pathname === '/__test/confirm') {
				mount(ConfirmHarness, { target });
			} else {
				mount(ShareHarness, { target });
			}
			window.__TEST_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let requestListener = (_req, res) => {
		res.statusCode = 503;
		res.end('Harness starting');
	};
	const server = http.createServer((req, res) => requestListener(req, res));

	let cleanedUp = false;
	const cleanupResources = async () => {
		if (cleanedUp) return;
		cleanedUp = true;
		server.closeAllConnections?.();
		if (server.listening) {
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		}
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
	};

	try {
		await new Promise((resolveListen, rejectListen) => {
			server.once('error', rejectListen);
			server.listen(0, '127.0.0.1', () => {
				server.removeListener('error', rejectListen);
				resolveListen(undefined);
			});
		});
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP server address');
		}

		const buildResult = await buildVite({
			root: repoRoot,
			cacheDir: viteCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'modal-dialog-virtual-harness',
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
					input: 'virtual:modal-harness-entry',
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
		if (!harnessJs || !harnessCss) {
			throw new Error('Expected in-memory harness.js and harness.css outputs');
		}

		const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
	<link rel="icon" href="data:," />
	<style>${harnessCss.replace(/<\/style/gi, '<\\/style')}</style>
</head>
<body>
	<div id="app"></div>
	<script type="module" src="/__harness/harness.js"></script>
</body>
</html>`;

		requestListener = (req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (
				url.pathname === '/__test/share' ||
				url.pathname === '/__test/artwork' ||
				url.pathname === '/__test/confirm'
			) {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(rawHtml);
				return;
			}
			if (url.pathname === '/__harness/harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			res.statusCode = 404;
			res.end('Not found');
		};

		return {
			origin: `http://127.0.0.1:${address.port}`,
			close: cleanupResources
		};
	} catch (initError) {
		await cleanupResources();
		throw initError;
	}
}

async function ensureModalHarness() {
	if (modalHarness) return modalHarness;
	modalHarness = await startModalViteHarness();
	return modalHarness;
}

/**
 * @param {any} t
 */
async function getSharedChromiumOrSkip(t) {
	if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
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
		const pwCacheDir = path.join(process.env.HOME || '/root', '.cache', 'ms-playwright');
		const cachedFullBrowsers = fs.existsSync(pwCacheDir)
			? fs
					.readdirSync(pwCacheDir)
					.filter((entry) => entry.startsWith('chromium-'))
					.map((entry) => path.join(pwCacheDir, entry, 'chrome-linux64', 'chrome'))
			: [];
		const cachedShells = fs.existsSync(pwCacheDir)
			? fs
					.readdirSync(pwCacheDir)
					.filter((entry) => entry.startsWith('chromium_headless_shell-'))
					.map((entry) =>
						path.join(pwCacheDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell')
					)
			: [];
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser',
			...cachedFullBrowsers,
			...cachedShells
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		sharedBrowser = await chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
		return sharedBrowser;
	}
}

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close().catch(() => {});
		sharedBrowser = null;
	}
	if (modalHarness) {
		await modalHarness.close();
		modalHarness = null;
	}
});

test('ShareButton locks document scroll, contains overscroll, dismisses on backdrop click, and restores prior overflow', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	for (const viewport of [
		{ width: 375, height: 667, label: 'mobile-375x667' },
		{ width: 1280, height: 800, label: 'desktop-1280x800' }
	]) {
		const context = await browser.newContext({ viewport });
		const page = await context.newPage();
		try {
			await page.goto(`${harness.origin}/__test/share`, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			// Seed a pre-existing inline overflow value and verify it is restored on close
			await page.evaluate(() => {
				document.documentElement.style.overflow = 'clip';
			});

			await page.getByRole('button', { name: 'Share this article' }).click();
			await page.waitForSelector('dialog.share-dialog[open]');

			const openMetrics = await page.evaluate(() => {
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('dialog.share-dialog')
				);
				const style = dialog ? getComputedStyle(dialog) : null;
				const rect = dialog ? dialog.getBoundingClientRect() : null;
				return {
					rootOverflow: document.documentElement.style.overflow,
					overscrollBehavior: style?.overscrollBehavior || '',
					overflowY: style?.overflowY || '',
					scrollYBefore: window.scrollY,
					rect: rect
						? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
						: null
				};
			});

			assert.equal(
				openMetrics.rootOverflow,
				'hidden',
				`${viewport.label}: expected documentElement overflow to be hidden while open`
			);
			assert.equal(
				openMetrics.overscrollBehavior,
				'contain',
				`${viewport.label}: expected .share-dialog overscroll-behavior: contain`
			);
			assert.equal(
				openMetrics.overflowY,
				'auto',
				`${viewport.label}: expected .share-dialog overflow-y: auto`
			);

			if (process.env.CAPTURE_PR_SCREENSHOTS === '1' && viewport.width === 375) {
				await page.screenshot({ path: '/tmp/share-dialog-mobile-375x667.png' });
			}

			// Wheel scroll inside and outside the open dialog leaves window.scrollY unchanged
			await page.mouse.move(viewport.width / 2, viewport.height / 2);
			await page.mouse.wheel(0, 500);
			await page.mouse.move(4, 4);
			await page.mouse.wheel(0, 500);
			await page.waitForTimeout(80);
			const scrollYAfterWheel = await page.evaluate(() => window.scrollY);
			assert.equal(
				scrollYAfterWheel - openMetrics.scrollYBefore,
				0,
				`${viewport.label}: wheel scroll behind open ShareButton must move window.scrollY by 0px`
			);

			// Clicking inside the share card keeps the dialog open
			assert.ok(openMetrics.rect);
			await page.mouse.click(
				(openMetrics.rect.left + openMetrics.rect.right) / 2,
				openMetrics.rect.top + 20
			);
			assert.equal(
				await page.evaluate(() =>
					Boolean(document.querySelector('dialog.share-dialog')?.hasAttribute('open'))
				),
				true,
				`${viewport.label}: clicking inside ShareButton dialog must not dismiss it`
			);

			// Clicking the dimmed backdrop closes ShareButton and restores prior inline overflow
			await page.mouse.click(2, 2);
			await page.waitForSelector('dialog.share-dialog[open]', { state: 'hidden' });
			assert.equal(
				await page.evaluate(() => document.documentElement.style.overflow),
				'clip',
				`${viewport.label}: backdrop dismissal must restore prior overflow`
			);

			// Escape key closes and restores overflow
			await page.getByRole('button', { name: 'Share this article' }).click();
			await page.waitForSelector('dialog.share-dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.keyboard.press('Escape');
			await page.waitForSelector('dialog.share-dialog[open]', { state: 'hidden' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

			// Unmounting while open restores overflow
			await page.getByRole('button', { name: 'Share this article' }).click();
			await page.waitForSelector('dialog.share-dialog[open]');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
			await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_SHARE());
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		} finally {
			await context.close();
		}
	}
});

test('ArtworkStudioModal locks scroll, anchors flush to bottom below 640px with safe-area footer padding, and preserves stacked locks', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/artwork`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Standalone ArtworkStudioModal on mobile (<640px)
		await page.click('#open-standalone-studio');
		await page.waitForSelector('dialog.artwork-studio-dialog[open]');

		const studioMetrics = await page.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog.artwork-studio-dialog')
			);
			const body = /** @type {HTMLElement | null} */ (
				document.querySelector('.artwork-studio-body')
			);
			const footer = /** @type {HTMLElement | null} */ (
				document.querySelector('.artwork-studio-footer')
			);
			const dialogStyle = dialog ? getComputedStyle(dialog) : null;
			const bodyStyle = body ? getComputedStyle(body) : null;
			const footerStyle = footer ? getComputedStyle(footer) : null;
			const dialogRect = dialog ? dialog.getBoundingClientRect() : null;
			const stylesheetText = Array.from(document.querySelectorAll('style'))
				.map((el) => el.textContent || '')
				.join('\n');
			return {
				rootOverflow: document.documentElement.style.overflow,
				dialogOverscroll: dialogStyle?.overscrollBehavior || '',
				bodyOverscroll: bodyStyle?.overscrollBehavior || '',
				dialogBottomStyle: dialogStyle?.bottom || '',
				dialogRectBottom: dialogRect?.bottom ?? -1,
				innerHeight: window.innerHeight,
				footerPaddingBottomPx: footerStyle ? Number.parseFloat(footerStyle.paddingBottom) : 0,
				hasSafeAreaFooterRule:
					/\.artwork-studio-footer[\s\S]*?padding-bottom:\s*calc\(0\.625rem\s*\+\s*env\(safe-area-inset-bottom\)\)/.test(
						stylesheetText
					),
				scrollYBefore: window.scrollY
			};
		});

		assert.equal(studioMetrics.rootOverflow, 'hidden');
		assert.equal(studioMetrics.dialogOverscroll, 'contain');
		assert.equal(studioMetrics.bodyOverscroll, 'contain');
		assert.equal(studioMetrics.dialogBottomStyle, '0px');
		assert.ok(
			Math.abs(studioMetrics.dialogRectBottom - studioMetrics.innerHeight) <= 1,
			`Expected .artwork-studio-dialog bottom (${studioMetrics.dialogRectBottom}) to anchor flush to viewport height (${studioMetrics.innerHeight})`
		);
		assert.equal(studioMetrics.hasSafeAreaFooterRule, true);
		assert.ok(studioMetrics.footerPaddingBottomPx >= 9.5);

		if (process.env.CAPTURE_PR_SCREENSHOTS === '1') {
			await page.screenshot({ path: '/tmp/artwork-studio-mobile-375x667.png' });
		}

		// Wheel scrolling behind open ArtworkStudioModal leaves window.scrollY unchanged
		await page.mouse.move(187, 300);
		await page.mouse.wheel(0, 500);
		await page.mouse.move(10, 10);
		await page.mouse.wheel(0, 500);
		await page.waitForTimeout(80);
		assert.equal(
			(await page.evaluate(() => window.scrollY)) - studioMetrics.scrollYBefore,
			0,
			'Wheel scroll behind open ArtworkStudioModal must move window.scrollY by 0px'
		);

		// Backdrop click dismisses idle ArtworkStudioModal and restores prior overflow
		await page.mouse.click(10, 10);
		await page.waitForSelector('dialog.artwork-studio-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 2. Stacked modal lifecycle preserves scroll lock until both dialogs close
		await page.click('#open-parent-modal');
		await page.waitForSelector('#parent-modal-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.click('#open-stacked-studio');
		await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		// Closing stacked ArtworkStudioModal keeps document scroll locked for the parent modal
		await page.click('.artwork-studio-footer button:has-text("Cancel")');
		await page.waitForSelector('dialog.artwork-studio-dialog--stacked[open]', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Closing stacked ArtworkStudioModal must keep scroll locked while parent modal remains open'
		);

		// Closing the parent modal restores the prior inline overflow ('clip')
		await page.click('#close-parent-modal');
		await page.waitForSelector('#parent-modal-dialog[open]', { state: 'hidden' });
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'clip',
			'Closing the last open modal must restore prior documentElement overflow'
		);

		// 3. Unmounting ArtworkStudioModal while open restores overflow
		await page.click('#open-standalone-studio');
		await page.waitForSelector('dialog.artwork-studio-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_ARTWORK());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});

test('ConfirmDialog focuses Cancel, handles Cancel/Escape/backdrop/async confirm, and preserves stacked scroll locks', async (t) => {
	const browser = await getSharedChromiumOrSkip(t);
	if (!browser) return;
	const harness = await ensureModalHarness();

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(`${harness.origin}/__test/confirm`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		await page.evaluate(() => {
			document.documentElement.style.overflow = 'clip';
		});

		// 1. Open dialog -> scroll locked, initial focus on Cancel button
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		const focusedText = await page.evaluate(() => document.activeElement?.textContent?.trim());
		assert.equal(focusedText, 'Cancel', 'expected initial focus on the safe Cancel button');

		// Cancel button closes dialog, restores overflow and trigger focus, and does not run onConfirm
		await page.locator('dialog.confirm-dialog button', { hasText: 'Cancel' }).click();
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-confirm-sync');
		let state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 0);
		assert.equal(state.cancelCount, 1);

		// 2. Escape key dismisses cleanly
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 0);
		assert.equal(state.cancelCount, 2);

		// 3. Backdrop click dismisses cleanly
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.mouse.click(10, 10);
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 0);
		assert.equal(state.cancelCount, 3);

		// 4. Async confirm disables button with busy state and blocks premature Escape/backdrop dismissal
		await page.click('#open-confirm-async');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		const confirmBtn = page.locator('dialog.confirm-dialog button', { hasText: 'Delete Post' });
		await confirmBtn.click();

		const busyBtn = page.locator('dialog.confirm-dialog button[aria-busy="true"]');
		await busyBtn.waitFor();
		assert.equal(await busyBtn.isDisabled(), true);
		assert.match((await busyBtn.textContent()) || '', /Deleting…/);

		// Escape and backdrop click are ignored while request is in flight
		await page.keyboard.press('Escape');
		await page.mouse.click(10, 10);
		assert.equal(await page.locator('dialog.confirm-dialog[open]').count(), 1);

		// Resolve async action -> dialog closes and scroll lock releases
		await page.evaluate(() => /** @type {any} */ (window).__RESOLVE_CONFIRM());
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
		state = await page.evaluate(() => /** @type {any} */ (window).__CONFIRM_STATE());
		assert.equal(state.confirmCount, 1);

		// 5. Stacked above parent modal -> Escape/Cancel closes only ConfirmDialog, preserves parent lock & focus
		await page.click('#open-confirm-parent');
		await page.waitForSelector('#confirm-parent-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.click('#open-stacked-confirm');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		await page.keyboard.press('Escape');
		await page.waitForSelector('dialog.confirm-dialog[open]', { state: 'hidden' });
		assert.equal(await page.locator('#confirm-parent-dialog[open]').count(), 1);
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-stacked-confirm');

		await page.click('#close-confirm-parent');
		await page.waitForSelector('#confirm-parent-dialog[open]', { state: 'hidden' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');

		// 6. Unmounting while open releases scroll lock
		await page.click('#open-confirm-sync');
		await page.waitForSelector('dialog.confirm-dialog[open]');
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(() => /** @type {any} */ (window).__UNMOUNT_CONFIRM());
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'clip');
	} finally {
		await context.close();
	}
});
