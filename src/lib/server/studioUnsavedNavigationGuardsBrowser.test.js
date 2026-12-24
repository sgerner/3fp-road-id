import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../..');

/**
 * @param {import('node:test').TestContext} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-gpu',
		'--disable-extensions',
		'--disable-background-networking'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

test('Playwright verifies unsaved navigation, beforeunload, local close/switch guards, and cleanup across all four studios', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-studio-guards-'));
	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;
	/** @type {import('node:http').Server | null} */
	let server = null;

	try {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'$app/state': `
				export const page = {
					url: new URL('https://3fp.org/groups/tbag/manage/membership?view=program'),
					params: { slug: 'tbag' },
					status: 200,
					error: null,
					data: {},
					form: null,
					route: { id: '/groups/[slug]/manage/membership' }
				};
			`,
			'$app/environment': `
				export const browser = true;
				export const dev = false;
				export const building = false;
				export const version = 'test';
			`,
			'$app/env/public': `
				export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
				export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
				export const PUBLIC_URL_BASE = 'https://3fp.org';
				export const PUBLIC_TURNSTILE_SITE_KEY = '';
				export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			`,
			'$app/forms': `
				export function enhance(form, submit) {
					const handler = async (event) => {
						event.preventDefault();
						const formData = new FormData(form);
						const submitter = event.submitter || null;
						const cb = typeof submit === 'function' ? submit({ formData, submitter }) : null;
						if (typeof cb === 'function') {
							const result = window.__NEXT_FORM_RESULT || { type: 'success', data: { success: true } };
							await cb({
								result,
								update: async () => {}
							});
						}
					};
					form.addEventListener('submit', handler);
					return {
						destroy() {
							form.removeEventListener('submit', handler);
						}
					};
				}
			`,
			'$app/navigation': `
				export function beforeNavigate(fn) {
					window.__BEFORE_NAVIGATE_HANDLERS = window.__BEFORE_NAVIGATE_HANDLERS || [];
					window.__BEFORE_NAVIGATE_HANDLERS.push(fn);
				}
				export function afterNavigate() {}
				export function onNavigate() {}
				export async function goto(url) {
					window.__LAST_GOTO = String(url);
				}
				export async function refreshAll() {}
				export async function invalidate() {}
				export async function invalidateAll() {}
				export function replaceState() {}
				export function pushState() {}
			`,
			'#lib/components/learn/LearnEditor.svelte': `
				<script>
					let { value = '', onReady = null, onChange = null } = $props();
					let current = $state(value);
					$effect(() => {
						onReady?.({
							getMarkdown: () => current,
							setMarkdown: (next) => { current = String(next ?? ''); }
						});
					});
				</script>
				<textarea
					data-testid="mock-learn-editor"
					value={current}
					oninput={(event) => {
						current = event.currentTarget.value;
						onChange?.(current);
					}}
				></textarea>
			`,
			'#lib/ai/assistantContext.svelte.js': `
				export function getAssistantContext() {
					return { register: () => () => {}, open: () => {} };
				}
			`,
			'#lib/components/groups/HostOrganizationSelector.svelte': `
				<script>
					let { label = 'Host organization' } = $props();
				</script>
				<div>{label}</div>
			`,
			'virtual:studio-harness': `
				import { mount, unmount } from 'svelte';
				import MembershipStudio from '/src/routes/groups/[slug]/manage/membership/+page.svelte';
				import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
				import NewsStudio from '/src/routes/groups/[slug]/manage/news/+page.svelte';
				import GroupSocialManager from '/src/lib/components/groups/GroupSocialManager.svelte';

				const COMPONENTS = {
					membership: MembershipStudio,
					ride: RideEditor,
					news: NewsStudio,
					social: GroupSocialManager
				};

				let activeInstance = null;

				window.__mountStudio = (name, props) => {
					if (activeInstance) {
						unmount(activeInstance);
						activeInstance = null;
					}
					window.__BEFORE_NAVIGATE_HANDLERS = [];
					const target = document.getElementById('app');
					target.innerHTML = '';
					activeInstance = mount(COMPONENTS[name], { target, props });
				};

				window.__unmountStudio = () => {
					if (activeInstance) {
						unmount(activeInstance);
						activeInstance = null;
					}
					window.__BEFORE_NAVIGATE_HANDLERS = [];
				};

				window.__triggerBeforeNavigate = (fromHref, toHref, { shallow = false, willUnload = false } = {}) => {
					let cancelled = false;
					const nav = {
						shallow,
						willUnload,
						from: { url: new URL(fromHref) },
						to: { url: new URL(toHref) },
						cancel: () => {
							cancelled = true;
						}
					};
					for (const fn of window.__BEFORE_NAVIGATE_HANDLERS || []) {
						fn(nav);
					}
					return cancelled;
				};

				window.__dispatchBeforeUnload = () => {
					const event = new Event('beforeunload', { cancelable: true });
					window.dispatchEvent(event);
					return event.defaultPrevented;
				};
			`
		};

		vite = await createViteServer({
			root: ROOT_DIR,
			cacheDir: viteCacheDir,
			configFile: false,
			appType: 'custom',
			logLevel: 'error',
			publicDir: false,
			optimizeDeps: { noDiscovery: true },
			server: {
				middlewareMode: true,
				ws: false,
				watch: null
			},
			resolve: {
				alias: [
					{ find: '#lib', replacement: path.join(ROOT_DIR, 'src/lib') },
					{ find: '$lib', replacement: path.join(ROOT_DIR, 'src/lib') }
				]
			},
			plugins: [
				{
					name: 'virtual-studio-guards',
					enforce: 'pre',
					resolveId(id) {
						if (Object.hasOwn(virtualModules, id)) {
							return `\0${id}`;
						}
						return null;
					},
					load(id) {
						if (id.startsWith('\0')) {
							const key = id.slice(1);
							if (Object.hasOwn(virtualModules, key)) {
								return virtualModules[key];
							}
						}
						return null;
					}
				},
				tailwindcss(),
				svelte({
					configFile: false,
					preprocess: vitePreprocess(),
					compilerOptions: { css: 'injected' }
				})
			]
		});

		server = http.createServer((req, res) => {
			if (req.url === '/harness') {
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(`<!doctype html>
					<html>
						<body>
							<div id="app"></div>
							<script type="module" src="/@id/__x00__virtual:studio-harness"></script>
						</body>
					</html>`);
				return;
			}
			vite?.middlewares(req, res, () => {
				res.statusCode = 404;
				res.end('Not found');
			});
		});

		await new Promise((resolve) => server?.listen(0, '127.0.0.1', () => resolve(undefined)));
		const address = /** @type {import('node:net').AddressInfo} */ (server.address());
		const baseUrl = `http://127.0.0.1:${address.port}`;

		const page = await browser.newPage();

		// Stub network calls so mounted studios never hit external backends
		await page.route('**/api/**', async (route) => {
			const url = route.request().url();
			const method = route.request().method();
			if (url.includes('/membership/program') && method === 'PUT') {
				const body = route.request().postDataJSON();
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						program: { ...body, enabled: body.enabled ?? true },
						tiers: body.tiers || [],
						form_fields: body.form_fields || []
					})
				});
				return;
			}
			if (url.includes('/api/rides') && (method === 'POST' || method === 'PUT')) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: { activity: { id: 'ride-1', slug: 'coffee-spin' } }
					})
				});
				return;
			}
			if (url.includes('/social/posts') && (method === 'POST' || method === 'PATCH')) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: { id: 'post-99', status: 'draft', caption: 'Saved draft' }
					})
				});
				return;
			}
			if (url.includes('/social')) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: {
							accounts: [{ id: 'acct-1', platform: 'facebook', status: 'active' }],
							posts: [],
							comments: [],
							comments_total: 0,
							items: []
						}
					})
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: {} })
			});
		});

		await page.goto(`${baseUrl}/harness`, { waitUntil: 'networkidle' });
		await page.waitForFunction(
			() => typeof (/** @type {any} */ (window).__mountStudio) === 'function'
		);

		// Helper to install deterministic window.confirm spy
		const installConfirmSpy = async (/** @type {boolean} */ returnValue) => {
			await page.evaluate((nextReturn) => {
				const win = /** @type {any} */ (window);
				win.__CONFIRM_MESSAGES = [];
				window.confirm = (msg) => {
					win.__CONFIRM_MESSAGES.push(String(msg ?? ''));
					return nextReturn;
				};
			}, returnValue);
		};

		// -------------------------------------------------------------------------
		// 1. Membership Studio
		// -------------------------------------------------------------------------
		await installConfirmSpy(false);
		await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			win.__mountStudio('membership', {
				data: {
					slug: 'tbag',
					initial_view: 'program',
					program_data: {
						group: { id: 'g1', slug: 'tbag', name: 'TBAG' },
						program: {
							enabled: true,
							access_mode: 'public',
							cta_label: 'Join',
							contribution_mode: 'donation',
							default_tier_id: null,
							policy_markdown: 'Be kind.',
							policy_version: 1
						},
						tiers: [],
						form_fields: [],
						members: [],
						applications: []
					}
				}
			});
		});

		// Clean initially
		let membershipClean = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/groups/tbag/manage/membership?view=program',
					'https://3fp.org/groups/tbag/manage/accounting'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(membershipClean, { cancelled: false, unloadBlocked: false, prompts: 0 });

		// Make program dirty by editing the CTA label
		await page.locator('#setting-cta').fill('Become a Member');

		let membershipDirty = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/groups/tbag/manage/membership?view=program',
					'https://3fp.org/groups/tbag/manage/accounting'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: [...win.__CONFIRM_MESSAGES]
			};
		});
		assert.equal(membershipDirty.cancelled, true);
		assert.equal(membershipDirty.unloadBlocked, true);
		assert.equal(membershipDirty.prompts.length, 1);

		// Unmount cleans up beforeunload listener
		await page.evaluate(() => /** @type {any} */ (window).__unmountStudio());
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__dispatchBeforeUnload()),
			false,
			'Membership Studio must remove beforeunload listener on unmount'
		);

		// -------------------------------------------------------------------------
		// 2. RideEditor
		// -------------------------------------------------------------------------
		await installConfirmSpy(false);
		await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			win.__mountStudio('ride', {
				manageMode: true,
				currentUser: { id: 'u1', email: 'host@example.org' },
				initialRide: {
					activity: {
						id: 'ride-1',
						slug: 'coffee-spin',
						title: 'Saturday Coffee Spin',
						summary: 'Easy pace',
						description: 'Meet at the park',
						status: 'published',
						timezone: 'America/Phoenix',
						starts_at: '2026-06-06T14:00:00.000Z',
						ends_at: '2026-06-06T16:00:00.000Z',
						start_location_name: 'Civic Park',
						start_location_address: '100 Main St',
						start_latitude: 33.42,
						start_longitude: -111.94,
						host_user_id: 'u1'
					},
					rideDetails: {
						participant_visibility: 'public',
						is_no_drop: true,
						image_urls: []
					},
					occurrences: [
						{
							id: 'occ-1',
							starts_at: '2026-06-06T14:00:00.000Z',
							ends_at: '2026-06-06T16:00:00.000Z',
							status: 'scheduled',
							rsvps: []
						}
					],
					hosts: [],
					difficultyLevels: [],
					ridingDisciplines: [],
					exclusions: [],
					emailTemplates: []
				}
			});
		});

		// Clean initially
		let rideClean = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/ride/coffee-spin/manage',
					'https://3fp.org/ride'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(rideClean, { cancelled: false, unloadBlocked: false, prompts: 0 });

		// Edit ride title -> dirty
		await page.getByLabel('Ride title').fill('Saturday Espresso Spin');
		let rideDirty = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/ride/coffee-spin/manage',
					'https://3fp.org/ride'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: [...win.__CONFIRM_MESSAGES]
			};
		});
		assert.equal(rideDirty.cancelled, true);
		assert.equal(rideDirty.unloadBlocked, true);
		assert.equal(rideDirty.prompts.length, 1);

		// Save ride -> resets savedRideFingerprint so navigation is clean again
		await page.getByRole('button', { name: 'Save changes' }).first().click();
		await page.waitForFunction(() => document.body.textContent?.includes('Ride updated.'));
		await installConfirmSpy(false);
		let rideAfterSave = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/ride/coffee-spin/manage',
					'https://3fp.org/ride'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(rideAfterSave, { cancelled: false, unloadBlocked: false, prompts: 0 });

		// Unmount cleans up beforeunload listener
		await page.evaluate(() => /** @type {any} */ (window).__unmountStudio());
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__dispatchBeforeUnload()),
			false,
			'RideEditor must remove beforeunload listener on unmount'
		);

		// -------------------------------------------------------------------------
		// 3. Updates Studio
		// -------------------------------------------------------------------------
		await installConfirmSpy(false);
		await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			win.__mountStudio('news', {
				data: {
					group: { id: 'g1', slug: 'tbag', name: 'TBAG' },
					posts: [
						{
							id: 'p1',
							slug: 'spring-rollout',
							title: 'Spring Rollout',
							is_published: true,
							published_at: '2026-05-01T12:00:00.000Z'
						}
					],
					selectedSlug: '',
					selectedPost: null,
					initialValues: {
						postId: '',
						title: '',
						summary: '',
						slug: '',
						bodyMarkdown: '',
						isPrivate: false
					},
					deliveryByPostId: {},
					memberEmailCount: 10,
					memberEmailCountsByStatus: { active: 10 },
					emailAudienceStatusOptions: ['active']
				},
				form: null
			});
		});

		// Clean initially
		let newsClean = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/groups/tbag/manage/news',
					'https://3fp.org/groups/tbag/manage/email'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(newsClean, { cancelled: false, unloadBlocked: false, prompts: 0 });

		// Type title -> dirty
		await page.locator('#update-title-field').fill('Draft Summer Update');
		let newsDirty = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/groups/tbag/manage/news',
					'https://3fp.org/groups/tbag/manage/email'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: [...win.__CONFIRM_MESSAGES]
			};
		});
		assert.equal(newsDirty.cancelled, true);
		assert.equal(newsDirty.unloadBlocked, true);
		assert.equal(newsDirty.prompts.length, 1);

		// Clicking archive link when confirm returns false aborts click (defaultPrevented)
		await installConfirmSpy(false);
		const archiveDeclined = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			const link = document.querySelector('a.post-card-link');
			if (!link) throw new Error('Archive post link not found');
			const event = new MouseEvent('click', { bubbles: true, cancelable: true });
			link.dispatchEvent(event);
			return {
				defaultPrevented: event.defaultPrevented,
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(archiveDeclined, { defaultPrevented: true, prompts: 1 });

		// Clicking archive link when confirm returns true prompts ONCE and does NOT double prompt on beforeNavigate
		await installConfirmSpy(true);
		const archiveAccepted = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			let preventedByHandler = false;
			/** @param {MouseEvent} e */
			const stopActualNavigation = (e) => {
				preventedByHandler = e.defaultPrevented;
				e.preventDefault();
			};
			document.addEventListener('click', stopActualNavigation, { once: true });
			const link = document.querySelector('a.post-card-link');
			if (!link) throw new Error('Archive post link not found');
			const event = new MouseEvent('click', { bubbles: true, cancelable: true });
			link.dispatchEvent(event);
			const navCancelled = win.__triggerBeforeNavigate(
				'https://3fp.org/groups/tbag/manage/news',
				'https://3fp.org/groups/tbag/manage/news?edit=spring-rollout#update-title-field'
			);
			return {
				defaultPrevented: preventedByHandler,
				navCancelled,
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(archiveAccepted, { defaultPrevented: false, navCancelled: false, prompts: 1 });

		// Unmount cleans up beforeunload listener
		await page.evaluate(() => /** @type {any} */ (window).__unmountStudio());
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__dispatchBeforeUnload()),
			false,
			'Updates Studio must remove beforeunload listener on unmount'
		);

		// -------------------------------------------------------------------------
		// 4. Social Media Studio
		// -------------------------------------------------------------------------
		await installConfirmSpy(false);
		await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			win.__mountStudio('social', {
				slug: 'tbag',
				canManageSocial: true,
				group: { id: 'g1', slug: 'tbag', name: 'TBAG' }
			});
		});

		// Open composer modal
		await page
			.getByRole('button', { name: /New post|Schedule/i })
			.first()
			.click();
		await page.locator('dialog.composer-dialog[open]').waitFor({ state: 'visible' });

		// Clean composer -> Escape closes without prompting
		const socialCleanEscape = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			const dialog = document.querySelector('dialog.composer-dialog');
			if (!dialog) throw new Error('Composer dialog not found');
			dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
			return {
				stillOpen: Boolean(document.querySelector('dialog.composer-dialog[open]')),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(socialCleanEscape, { stillOpen: false, prompts: 0 });

		// Reopen composer and type caption -> dirty
		await page
			.getByRole('button', { name: /New post|Schedule/i })
			.first()
			.click();
		await page.locator('dialog.composer-dialog[open]').waitFor({ state: 'visible' });
		await page.locator('dialog.composer-dialog textarea').first().fill('Saturday ride photos!');

		// Escape (cancel event) opens ConfirmDialog and keeps composer dialog open when declined
		await page.evaluate(() => {
			const dialog = document.querySelector('dialog.composer-dialog');
			if (!dialog) throw new Error('Composer dialog not found');
			dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
		});
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const socialDirtyEscape = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				stillOpen: Boolean(document.querySelector('dialog.composer-dialog[open]')),
				confirmOpen: Boolean(document.querySelector('dialog.confirm-dialog[open]')),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(socialDirtyEscape, { stillOpen: true, confirmOpen: true, prompts: 0 });
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Keep editing' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));

		// Route navigation and beforeunload also warn while composer is dirty
		await installConfirmSpy(false);
		const socialDirtyNav = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				cancelled: win.__triggerBeforeNavigate(
					'https://3fp.org/groups/tbag/manage/social',
					'https://3fp.org/groups/tbag/manage/presence'
				),
				unloadBlocked: win.__dispatchBeforeUnload(),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(socialDirtyNav, { cancelled: true, unloadBlocked: true, prompts: 1 });

		// Saving draft resets dirty state so closing no longer prompts
		await installConfirmSpy(false);
		await page
			.locator('dialog.composer-dialog')
			.getByRole('button', { name: /^Draft$/i })
			.click();
		await page.waitForFunction(() => document.body.textContent?.includes('Draft saved.'));
		await page.locator('dialog.composer-dialog button[aria-label="Close dialog"]').click();
		const socialAfterDraftSave = await page.evaluate(() => {
			const win = /** @type {any} */ (window);
			return {
				stillOpen: Boolean(document.querySelector('dialog.composer-dialog[open]')),
				prompts: win.__CONFIRM_MESSAGES.length
			};
		});
		assert.deepEqual(socialAfterDraftSave, { stillOpen: false, prompts: 0 });

		// Unmount cleans up beforeunload listener
		await page.evaluate(() => /** @type {any} */ (window).__unmountStudio());
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__dispatchBeforeUnload()),
			false,
			'Social Media Studio must remove beforeunload listener on unmount'
		);
	} finally {
		await browser.close().catch(() => {});
		await vite?.close().catch(() => {});
		server?.closeAllConnections?.();
		await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
	}
});
