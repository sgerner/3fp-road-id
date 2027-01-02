import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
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

function findCachedChromiumExecutables() {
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

/**
 * @param {import('node:test').TestContext} t
 */
async function getBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args });
		return sharedBrowser;
	} catch {
		const executablePath = [
			...findCachedChromiumExecutables(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'route-focus-live-regions-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/');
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
		'$env/dynamic/public': `
			export const env = {};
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
			export function enhance(form, submit) {
				const handleSubmit = async (event) => {
					const handler = globalThis.__ENHANCE_SUBMIT_HANDLER;
					if (typeof handler !== 'function') return;
					event.preventDefault();
					const action =
						event.submitter?.getAttribute?.('formaction') || form.getAttribute('action') || '';
					const formData = new FormData(form, event.submitter || undefined);
					let cancelled = false;
					const callback =
						typeof submit === 'function'
							? await submit({
									formElement: form,
									formData,
									action: new URL(action, window.location.href),
									cancel: () => {
										cancelled = true;
									},
									submitter: event.submitter || null
								})
							: null;
					if (cancelled) return;
					const result = await handler({ action, formData, form });
					if (typeof callback === 'function') {
						await callback({
							result,
							update: async () => {},
							formElement: form,
							formData,
							action: new URL(action, window.location.href)
						});
					}
				};
				form.addEventListener('submit', handleSubmit);
				return {
					destroy() {
						form.removeEventListener('submit', handleSubmit);
					}
				};
			}
		`,
		'@stripe/stripe-js': `
			export async function loadStripe() {
				return {
					elements() {
						return {
							create() {
								return {
									mount() {},
									unmount() {},
									destroy() {}
								};
							}
						};
					},
					async confirmPayment() {
						return { error: null };
					}
				};
			}
		`,
		'virtual:test-toaster.svelte': `
			<script>
				import { Toast } from '@skeletonlabs/skeleton-svelte';
				let { toaster } = $props();
			</script>
			<Toast.Group {toaster}>
				{#snippet children(toast)}
					<Toast {toast} class="card preset-tonal-surface border p-3 text-sm shadow-lg">
						<Toast.Message>
							{#if toast.title}
								<Toast.Title class="font-bold">{toast.title}</Toast.Title>
							{/if}
							{#if toast.description}
								<Toast.Description>{toast.description}</Toast.Description>
							{/if}
						</Toast.Message>
					</Toast>
				{/snippet}
			</Toast.Group>
		`,
		'virtual:route-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import TestToaster from 'virtual:test-toaster.svelte';
			import { toaster } from '/src/routes/toaster-svelte';
			import '/src/app.css';
			import RidePage from '/src/routes/ride/+page.svelte';
			import GroupsPage from '/src/routes/groups/+page.svelte';
			import SafePassingLawsPage from '/src/routes/learn/safe-passing-laws/+page.svelte';
			import GetInvolvedPage from '/src/routes/get-involved/+page.svelte';
			import GroupAssetsPage from '/src/routes/groups/[slug]/assets/+page.svelte';
			import GroupMembershipPage from '/src/routes/groups/[slug]/membership/+page.svelte';
			import GroupManageMembershipPage from '/src/routes/groups/[slug]/manage/membership/+page.svelte';
			import GroupManageAccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';
			import GroupManageSocialPage from '/src/routes/groups/[slug]/manage/social/+page.svelte';
			import ArtworkStyleFields from '/src/lib/components/ai/ArtworkStyleFields.svelte';
			import GroupManagePresencePage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
			import GroupManageEmailPage from '/src/routes/groups/[slug]/manage/email/+page.svelte';
			import GroupSiteBlockEditor from '/src/lib/components/groups/GroupSiteBlockEditor.svelte';
			import GroupAssetShowcase from '/src/lib/components/groups/GroupAssetShowcase.svelte';
			import CoordinatePinPicker from '/src/lib/components/map/CoordinatePinPicker.svelte';
			import HostOrganizationSelector from '/src/lib/components/groups/HostOrganizationSelector.svelte';
			import MerchPage from '/src/routes/merch/+page.svelte';
			import MerchCheckoutPage from '/src/routes/merch/checkout/+page.svelte';
			import MerchOrdersPage from '/src/routes/merch/orders/+page.svelte';
			import VolunteerNewPage from '/src/routes/volunteer/new/+page.svelte';
			import VolunteerEventDetailPage from '/src/routes/volunteer/[slug]/+page.svelte';
			import VolunteerManagePage from '/src/routes/volunteer/[slug]/manage/+page.svelte';
			import CommunicationsStep from '/src/lib/components/volunteer/CommunicationsStep.svelte';
			import SmsInlineSection from '/src/lib/components/sms/SmsInlineSection.svelte';
			import SmsPreferencesSheet from '/src/lib/components/sms/SmsPreferencesSheet.svelte';
			import MessagesPage from '/src/routes/messages/+page.svelte';
			import GroupAssetManager from '/src/lib/components/groups/GroupAssetManager.svelte';
			import GroupSponsorshipQueue from '/src/lib/components/groups/GroupSponsorshipQueue.svelte';
			import GroupNewsEditorForm from '/src/lib/components/groups/GroupNewsEditorForm.svelte';
			import VolunteerEventsExplorer from '/src/lib/components/volunteer/VolunteerEventsExplorer.svelte';
			import ManageFilterToolbar from '/src/lib/components/volunteer/manage/ManageFilterToolbar.svelte';
			import SignupManagement from '/src/lib/components/volunteer/manage/SignupManagement.svelte';
			import EventHostManagement from '/src/lib/components/volunteer/manage/EventHostManagement.svelte';
			import MicrositePage from '/src/routes/[siteSlug]/+page.svelte';
			import MicrositeAssetsPage from '/src/routes/[siteSlug]/assets/+page.svelte';
			import AdminGroupsOutreachPage from '/src/routes/admin/groups/outreach/+page.svelte';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';

			const ROUTES = {
				'/ride': RidePage,
				'/groups': GroupsPage,
				'/learn/safe-passing-laws': SafePassingLawsPage,
				'/get-involved': GetInvolvedPage,
				'/groups/tempe-bicycle-action-group/assets': GroupAssetsPage,
				'/groups/tempe-bicycle-action-group/membership': GroupMembershipPage,
				'/groups/tempe-bicycle-action-group/manage/membership': GroupManageMembershipPage,
				'/groups/tempe-bicycle-action-group/manage/accounting': GroupManageAccountingPage,
				'/groups/tempe-bicycle-action-group/manage/presence': GroupManagePresencePage,
				'/groups/tempe-bicycle-action-group/manage/email': GroupManageEmailPage,
				'/__test/group-site-block-editor': GroupSiteBlockEditor,
				'/groups/tempe-bicycle-action-group/manage/social': GroupManageSocialPage,
				'/__test/artwork-style-fields': ArtworkStyleFields,
				'/__test/group-asset-showcase': GroupAssetShowcase,
				'/__test/coordinate-pin-picker': CoordinatePinPicker,
				'/__test/host-organization-selector': HostOrganizationSelector,
				'/merch': MerchPage,
				'/merch/checkout': MerchCheckoutPage,
				'/merch/orders': MerchOrdersPage,
				'/volunteer/new': VolunteerNewPage,
				'/volunteer/spring-bike-valet': VolunteerEventDetailPage,
				'/volunteer/spring-bike-valet/manage': VolunteerManagePage,
				'/volunteer/communications-step': CommunicationsStep,
				'/__test/sms-inline-section': SmsInlineSection,
				'/__test/sms-preferences-sheet': SmsPreferencesSheet,
				'/messages': MessagesPage,
				'/__test/group-asset-manager': GroupAssetManager,
				'/__test/group-sponsorship-queue': GroupSponsorshipQueue,
				'/__test/group-news-editor-form': GroupNewsEditorForm,
				'/__test/volunteer-events-explorer': VolunteerEventsExplorer,
				'/__test/manage-filter-toolbar': ManageFilterToolbar,
				'/__test/signup-management': SignupManagement,
				'/__test/event-host-management': EventHostManagement,
				'/3feetplease/get-involved': MicrositePage,
				'/3feetplease/laws': MicrositePage,
				'/3feetplease/assets': MicrositeAssetsPage,
				'/desert-riders': MicrositePage,
				'/desert-riders/assets': MicrositeAssetsPage,
				'/admin/groups/outreach': AdminGroupsOutreachPage,
				'/__test/ride-editor': RideEditor
			};

			let activeInstance = null;
			let activeToasterInstance = null;

			globalThis.__mountRoute = async ({
				pathname,
				data,
				form = null,
				componentProps = null,
				withToaster = false
			}) => {
				const Component = ROUTES[pathname];
				if (!Component) throw new Error('Unknown route: ' + pathname);
				const appTarget = document.getElementById('app');
				let toastTarget = document.getElementById('toast-root');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				if (activeToasterInstance) {
					unmount(activeToasterInstance);
					activeToasterInstance = null;
				}
				if (toastTarget) {
					toastTarget.innerHTML = '';
				}
				appTarget.innerHTML = '';
				if (withToaster) {
					if (!toastTarget) {
						toastTarget = document.createElement('div');
						toastTarget.id = 'toast-root';
						document.body.appendChild(toastTarget);
					}
					toaster.dismiss();
					activeToasterInstance = mount(TestToaster, {
						target: toastTarget,
						props: { toaster }
					});
				}
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data ?? {};

				const resolvedProps = componentProps
					? {
							...componentProps,
							...(pathname === '/volunteer/communications-step'
								? {
										onSendImmediateEmail: async (payload) => {
											const response = await fetch('/api/test/send-immediate-email', {
												method: 'POST',
												headers: { 'content-type': 'application/json' },
												body: JSON.stringify(payload)
											});
											const body = await response.json();
											if (!response.ok) {
												throw new Error(body?.error || 'Failed to send email');
											}
											return body;
										}
									}
								: {}),
							...(pathname === '/__test/manage-filter-toolbar'
								? {
										onPillChange: () => {},
										onSearch: () => {},
										filters: Array.isArray(componentProps.filters)
											? componentProps.filters.map((filter) => ({
													...filter,
													onChange: () => {}
												}))
											: []
									}
								: {})
						}
					: form !== null
						? { data, form }
						: { data };

				activeInstance = mount(Component, {
					target: appTarget,
					props: resolvedProps
				});
				flushSync();
				await tick();
			};
			globalThis.__ROUTE_HARNESS_READY = true;
		`
	};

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
				name: 'route-focus-virtuals',
				enforce: 'pre',
				resolveId(id) {
					return id in virtualModules ? `\0${id}` : null;
				},
				load(id) {
					return id.startsWith('\0') && id.slice(1) in virtualModules
						? virtualModules[id.slice(1)]
						: null;
				}
			},
			tailwindcss(),
			svelte({ configFile: false, preprocess: vitePreprocess() })
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:route-focus-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'route-focus-client.js',
					assetFileNames: 'route-focus-client.[ext]'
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

	const html = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<link rel="stylesheet" href="/route-focus-client.css" />
	</head>
	<body>
		<button id="test-focus-anchor" type="button" style="position:fixed;top:0;left:0;z-index:9999;">Focus anchor</button>
		<div id="app"></div>
		<script type="module" src="/route-focus-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/route-focus-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/route-focus-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(html);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object', 'Expected HTTP server address');

	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		close: async () => {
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
 * Focus the element immediately preceding `selector` in DOM tab order and press Tab
 * so Chromium activates `:focus-visible` via keyboard navigation.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 */
async function tabIntoControl(page, selector) {
	const positioned = await page.evaluate((sel) => {
		const target = document.querySelector(sel);
		if (!(target instanceof HTMLElement)) return false;
		const focusables = Array.from(
			document.querySelectorAll('button, input, textarea, select, a[href], summary, [tabindex]')
		).filter((node) => {
			if (
				!(node instanceof HTMLElement) ||
				node.hasAttribute('disabled') ||
				node.tabIndex < 0 ||
				node.getClientRects().length === 0
			) {
				return false;
			}
			const closedDetails = node.closest('details:not([open])');
			if (closedDetails && !(node.tagName === 'SUMMARY' && node.parentElement === closedDetails)) {
				return false;
			}
			return true;
		});
		const idx = focusables.indexOf(target);
		if (idx <= 0) return false;
		const prev = focusables[idx - 1];
		if (!(prev instanceof HTMLElement)) return false;
		prev.focus();
		return true;
	}, selector);
	assert.equal(positioned, true, `Expected preceding focusable control before ${selector}`);
	await page.keyboard.press('Tab');
}

/**
 * Measure computed outline and border metrics for a focused control (and optional wrapper).
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @param {boolean} checkParentBorder
 */
async function readFocusMetrics(page, selector, checkParentBorder) {
	return page.evaluate(
		({ sel, inspectParent }) => {
			const el = document.querySelector(sel);
			if (!(el instanceof HTMLElement)) return null;
			const style = getComputedStyle(el);
			const parentEl = inspectParent ? el.parentElement : null;
			const parentStyle = parentEl instanceof HTMLElement ? getComputedStyle(parentEl) : null;
			return {
				isActive: document.activeElement === el,
				matchesFocusVisible: el.matches(':focus-visible'),
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth,
				outlineOffset: style.outlineOffset,
				borderTopColor: style.borderTopColor,
				parentBorderTopColor: parentStyle ? parentStyle.borderTopColor : null
			};
		},
		{ sel: selector, inspectParent: checkParentBorder }
	);
}

/**
 * Measure WCAG 2.x relative-luminance contrast ratio between an element's computed outlineColor
 * and its adjacent rendered surface (composited parent background chain up to <html> using the
 * active `[data-theme="3fp"]` theme colors).
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 */
async function readOutlineContrastMetrics(page, selector) {
	return page.evaluate((sel) => {
		const el = document.querySelector(sel);
		if (!(el instanceof HTMLElement)) return null;
		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d');
		if (!ctx) return null;

		/** @param {string} colorStr @returns {[number, number, number, number]} */
		const parseRgba = (colorStr) => {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = colorStr;
			ctx.fillRect(0, 0, 1, 1);
			const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
			return [r / 255, g / 255, b / 255, a / 255];
		};
		/**
		 * @param {[number, number, number, number]} fg
		 * @param {[number, number, number, number]} bg
		 * @returns {[number, number, number, number]}
		 */
		const blend = (fg, bg) => {
			const alpha = fg[3] + bg[3] * (1 - fg[3]);
			if (alpha === 0) return [1, 1, 1, 0];
			return [
				(fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / alpha,
				(fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / alpha,
				(fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / alpha,
				alpha
			];
		};
		/** @param {[number, number, number, number]} rgba */
		const relLum = (rgba) => {
			const [r, g, b] = rgba;
			/** @param {number} c */
			const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
			return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
		};
		/** @param {[number, number, number, number]} rgba */
		const toRgbString = (rgba) =>
			`rgb(${Math.round(rgba[0] * 255)}, ${Math.round(rgba[1] * 255)}, ${Math.round(rgba[2] * 255)})`;

		/** @type {Array<[number, number, number, number]>} */
		const layers = [];
		let cur = el.parentElement;
		while (cur && cur !== document.documentElement) {
			layers.unshift(parseRgba(getComputedStyle(cur).backgroundColor));
			cur = cur.parentElement;
		}
		const rootBg = parseRgba(getComputedStyle(document.documentElement).backgroundColor);
		/** @type {[number, number, number, number]} */
		let surface = rootBg[3] > 0 ? blend(rootBg, [1, 1, 1, 1]) : [1, 1, 1, 1];
		for (const layer of layers) {
			surface = blend(layer, surface);
		}

		const outlineRaw = parseRgba(getComputedStyle(el).outlineColor);
		const outline = blend(outlineRaw, surface);
		const l1 = Math.max(relLum(outline), relLum(surface));
		const l2 = Math.min(relLum(outline), relLum(surface));
		const contrastRatio = Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2));

		const rootStyle = getComputedStyle(document.documentElement);
		const primary500Rgb = toRgbString(
			parseRgba(rootStyle.getPropertyValue('--color-primary-500').trim())
		);
		const surface950Rgb = toRgbString(
			parseRgba(rootStyle.getPropertyValue('--color-surface-950').trim())
		);

		return {
			outlineRgb: toRgbString(outline),
			surfaceRgb: toRgbString(surface),
			contrastRatio,
			primary500Rgb,
			surface950Rgb
		};
	}, selector);
}

const RIDE_FIXTURE_DATA = {
	rides: [],
	totalRides: 0,
	page: 1,
	totalPages: 1,
	pageSize: 24,
	filters: {
		q: '',
		difficulty: 'all',
		needsHost: false,
		host_group_id: '',
		country: '',
		state_region: '',
		city: '',
		sort: '',
		view: 'list',
		page: 1
	},
	difficultyOptions: ['Beginner', 'Casual', 'Challenging', 'Expert'],
	hostGroups: [],
	defaultMonth: '2026-12',
	activeMonth: '2026-12',
	calendarRides: [],
	mapRides: [],
	user: null
};

const GROUPS_FIXTURE_DATA = {
	groups: [],
	totalGroups: 0,
	directoryTotalGroups: 0,
	regionCount: 0,
	filters: {
		q: '',
		country: '',
		state_region: '',
		sort: 'name',
		view: 'list',
		group_type_ids: [],
		riding_discipline_ids: [],
		audience_focus_ids: [],
		skill_level_ids: []
	},
	groupTypes: [],
	ridingDisciplines: [],
	audienceFocuses: [],
	skillLevels: [],
	mapGroups: [],
	user: null
};

const SAFE_PASSING_LAWS_FIXTURE_DATA = {
	article: {
		slug: 'safe-passing-laws',
		title: 'State Safe-Passing Laws'
	},
	siteOrigin: 'https://3fp.org',
	visitorStateCode: ''
};

const GET_INVOLVED_FIXTURE_DATA = {
	opportunities: [
		{
			id: 'opp-ambassador',
			title: 'Local Ambassador',
			description: 'Be a trusted connector for your local cycling community.'
		}
	],
	isAdmin: true,
	user: { id: 'admin-user-1' },
	turnstileEnabled: false,
	prefill: { fullName: '', email: '', phone: '' }
};

test('search bars on /learn/safe-passing-laws, /ride, and /groups retain 2px solid focus-visible outlines in standard and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const cases = [
			{
				pathname: '/learn/safe-passing-laws',
				selector: '#laws-search',
				data: SAFE_PASSING_LAWS_FIXTURE_DATA
			},
			{
				pathname: '/ride',
				selector: 'input[aria-label="Search rides"]',
				data: RIDE_FIXTURE_DATA
			},
			{
				pathname: '/groups',
				selector: 'input[aria-label="Search groups"]',
				data: GROUPS_FIXTURE_DATA
			}
		];

		for (const routeCase of cases) {
			await page.evaluate(
				async ({ pathname, data }) => {
					await /** @type {any} */ (window).__mountRoute({ pathname, data });
				},
				{ pathname: routeCase.pathname, data: routeCase.data }
			);

			for (const themeClass of ['dark', '']) {
				await page.evaluate((cls) => {
					document.documentElement.className = cls;
				}, themeClass);
				await page.emulateMedia({ forcedColors: 'none' });
				await page.locator('#test-focus-anchor').focus();

				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					const parent = el?.parentElement;
					return parent instanceof HTMLElement ? getComputedStyle(parent).borderTopColor : null;
				}, routeCase.selector);

				await tabIntoControl(page, routeCase.selector);
				const standardMetrics = await readFocusMetrics(page, routeCase.selector, true);
				assert.ok(standardMetrics, `Expected search input on ${routeCase.pathname}`);
				assert.equal(standardMetrics.isActive, true, `Expected Tab focus on ${routeCase.pathname}`);
				assert.equal(
					standardMetrics.matchesFocusVisible,
					true,
					`Expected :focus-visible on ${routeCase.pathname}`
				);
				assert.equal(
					standardMetrics.outlineStyle,
					'solid',
					`Expected solid outline on ${routeCase.pathname} (${themeClass || 'light'})`
				);
				assert.equal(
					standardMetrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${routeCase.pathname} (${themeClass || 'light'})`
				);
				assert.equal(
					standardMetrics.outlineOffset,
					'-2px',
					`Expected -2px outline-offset on ${routeCase.pathname} (${themeClass || 'light'})`
				);
				assert.notEqual(
					standardMetrics.parentBorderTopColor,
					unfocusedBorder,
					`Expected focus-within border transition on ${routeCase.pathname} (${themeClass || 'light'})`
				);
			}

			await page.emulateMedia({ forcedColors: 'active' });
			await tabIntoControl(page, routeCase.selector);
			const forcedMetrics = await readFocusMetrics(page, routeCase.selector, true);
			assert.ok(forcedMetrics, `Expected forced-colors metrics on ${routeCase.pathname}`);
			assert.equal(
				forcedMetrics.isActive,
				true,
				`Expected Tab focus in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.outlineOffset,
				'-2px',
				`Expected -2px outline-offset in forced-colors mode on ${routeCase.pathname}`
			);
		}
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/get-involved inputs retain 2px solid focus-visible outlines in standard and forced-colors modes and feedback banners expose live-region roles', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data, form }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/get-involved',
					data,
					form
				});
			},
			{
				data: GET_INVOLVED_FIXTURE_DATA,
				form: {
					interestError: 'Please check your email address.',
					interestSuccess: 'Thanks! We received your interest and will follow up soon.',
					createOpportunityError: 'Title is required.',
					createOpportunitySuccess: 'Volunteer opportunity posted.'
				}
			}
		);

		const inputSelectors = ['#fullName', '#email', '#phone', '#message', '#title', '#description'];

		// 1. Standard mode (dark and light): 2px solid outline + preserved focus:border-primary-500 transition
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of inputSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus:border-primary-500 transition on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		// 2. Forced-colors mode: all 6 inputs retain a 2px solid outline
		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of inputSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}

		await page.emulateMedia({ forcedColors: 'none' });

		// 3. Verify live-region ARIA roles on Express Interest and Admin feedback banners
		const bannerChecks = await page.evaluate(() => {
			/**
			 * @param {string} text
			 */
			const findBanner = (text) => {
				const el = Array.from(document.querySelectorAll('div')).find(
					(node) => node.textContent?.trim() === text
				);
				if (!(el instanceof HTMLElement)) return null;
				return {
					role: el.getAttribute('role'),
					ariaLive: el.getAttribute('aria-live')
				};
			};
			return {
				interestError: findBanner('Please check your email address.'),
				interestSuccess: findBanner('Thanks! We received your interest and will follow up soon.'),
				createOpportunityError: findBanner('Title is required.'),
				createOpportunitySuccess: findBanner('Volunteer opportunity posted.')
			};
		});

		assert.deepEqual(bannerChecks.interestError, {
			role: 'alert',
			ariaLive: null
		});
		assert.deepEqual(bannerChecks.interestSuccess, {
			role: 'status',
			ariaLive: 'polite'
		});
		assert.deepEqual(bannerChecks.createOpportunityError, {
			role: 'alert',
			ariaLive: null
		});
		assert.deepEqual(bannerChecks.createOpportunitySuccess, {
			role: 'status',
			ariaLive: 'polite'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('volunteer signup transfers focus to confirmation heading, updates LiveStatusRegion without duplicate status roles, and wires all five disclosure toggles and alert banners across volunteer flows', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(
		Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();
	const longDescription =
		'Join our community bike valet team to welcome riders, tag bicycles securely, and keep the corral running smoothly throughout the festival. '.repeat(
			5
		);

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.route('**/api/**', async (route) => {
			const reqUrl = new URL(route.request().url());
			const method = route.request().method();
			if (reqUrl.pathname === '/api/v1/volunteer-signups' && method === 'POST') {
				await route.fulfill({
					status: 201,
					contentType: 'application/json',
					body: JSON.stringify({
						data: {
							id: 'signup-1',
							event_id: 'ev-slug-1',
							opportunity_id: 'opp-1',
							volunteer_user_id: 'vol-1',
							volunteer_name: 'Alex Rider',
							volunteer_email: 'rider@example.org',
							status: 'approved'
						}
					})
				});
				return;
			}
			if (reqUrl.pathname === '/api/v1/volunteer-signup-shifts' && method === 'POST') {
				await route.fulfill({
					status: 201,
					contentType: 'application/json',
					body: JSON.stringify({
						data: {
							id: 'assign-1',
							signup_id: 'signup-1',
							shift_id: 'shift-1',
							status: 'approved'
						}
					})
				});
				return;
			}
			if (reqUrl.pathname.startsWith('/api/v1/volunteer-events') && method === 'GET') {
				const pastEvent = {
					id: 'ev-past-1',
					slug: 'fall-bike-valet',
					title: 'Fall Bike Valet',
					summary: 'Previous bike valet event',
					description: 'Full previous description',
					event_start: futureStart,
					event_end: futureEnd,
					timezone: 'America/Phoenix',
					location_name: 'Tempe Beach Park',
					event_type_slug: 'ride',
					status: 'published'
				};
				const isSingle =
					reqUrl.pathname !== '/api/v1/volunteer-events' ||
					reqUrl.searchParams.get('single') === 'true';
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: isSingle ? pastEvent : [pastEvent]
					})
				});
				return;
			}
			if (
				reqUrl.pathname === '/api/v1/volunteer-opportunities' ||
				reqUrl.pathname === '/api/v1/volunteer-opportunity-shifts' ||
				reqUrl.pathname === '/api/v1/volunteer-custom-questions' ||
				reqUrl.pathname === '/api/v1/volunteer-event-emails'
			) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: [] })
				});
				return;
			}
			if (reqUrl.pathname === '/api/test/send-immediate-email' && method === 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ sentCount: 5, historyRecorded: true })
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					ok: true,
					preferences: { volunteer_reminders: false, admin_messages: false }
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. /volunteer/[slug]: disclosures + signup focus transfer + LiveStatusRegion
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/spring-bike-valet',
					data
				});
			},
			{
				data: {
					user: {
						id: 'vol-1',
						email: 'rider@example.org',
						user_metadata: { full_name: 'Alex Rider' }
					},
					eventFinished: false,
					organizerEmail: 'organizer@example.org',
					hostGroup: null,
					event: {
						id: 'ev-slug-1',
						slug: 'spring-bike-valet',
						title: 'Spring Bike Valet',
						summary: 'Secure bike parking downtown.',
						description: longDescription,
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						location_name: 'Tempe Beach Park',
						contact_email: 'organizer@example.org',
						status: 'published'
					},
					opportunities: [
						{
							id: 'opp-1',
							event_id: 'ev-slug-1',
							title: 'Corral Greeter',
							description: longDescription,
							opportunity_type: 'coordination',
							shifts: [
								{
									id: 'shift-1',
									opportunity_id: 'opp-1',
									starts_at: futureStart,
									ends_at: futureEnd,
									timezone: 'America/Phoenix',
									capacity: 6
								}
							]
						}
					],
					customQuestions: [],
					eventSignups: [],
					userSignups: []
				}
			}
		);

		// Overview disclosure
		const overviewBtn = page.locator('button[aria-controls="volunteer-event-overview-details"]');
		assert.equal(await overviewBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await page.locator('#volunteer-event-overview-details').count(), 1);
		await overviewBtn.click();
		assert.equal(await overviewBtn.getAttribute('aria-expanded'), 'true');

		// Opportunity description disclosure
		const oppBtn = page.locator('button[aria-controls="opportunity-description-opp-1"]');
		assert.equal(await oppBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await page.locator('#opportunity-description-opp-1').count(), 1);
		await oppBtn.click();
		assert.equal(await oppBtn.getAttribute('aria-expanded'), 'true');

		// Have a question? disclosure (conditional aria-controls)
		const questionBtn = page.getByRole('button', { name: /Have a question\?/i });
		assert.equal(await questionBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await questionBtn.getAttribute('aria-controls'), null);
		await questionBtn.click();
		assert.equal(await questionBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(await questionBtn.getAttribute('aria-controls'), 'volunteer-question-panel');
		assert.equal(await page.locator('#volunteer-question-panel').count(), 1);
		await questionBtn.click();
		assert.equal(await questionBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await questionBtn.getAttribute('aria-controls'), null);

		// Select shift (single shift is auto-selected when only one exists) and submit signup
		const shiftButton = page.locator('button[aria-pressed]').first();
		if ((await shiftButton.getAttribute('aria-pressed')) !== 'true') {
			await shiftButton.click();
		}
		assert.equal(await shiftButton.getAttribute('aria-pressed'), 'true');

		const submitBtn = page.getByRole('button', { name: /Sign me up!/i });
		await submitBtn.click();

		await page.waitForSelector('#signup-success-heading');

		// Verify focus transferred to confirmation heading and no duplicate role="status" on visible confirmation section
		const signupFocusCheck = await page.evaluate(() => {
			const heading = document.getElementById('signup-success-heading');
			const section = heading?.closest('section');
			return {
				activeId: document.activeElement?.id ?? null,
				tabIndex: heading instanceof HTMLElement ? heading.tabIndex : null,
				sectionRole: section?.getAttribute('role') ?? null,
				headingRole: heading?.getAttribute('role') ?? null
			};
		});
		assert.equal(
			signupFocusCheck.activeId,
			'signup-success-heading',
			'Expected document.activeElement to move to #signup-success-heading after signup submission'
		);
		assert.equal(signupFocusCheck.tabIndex, -1);
		assert.equal(signupFocusCheck.sectionRole, null);
		assert.equal(signupFocusCheck.headingRole, null);

		// Verify pre-mounted LiveStatusRegion announces signup confirmation
		await page.waitForFunction(() => {
			const region = document.getElementById('volunteer-signup-live-status');
			return Boolean(region && region.textContent && region.textContent.trim().length > 0);
		});
		const signupLiveText = await page.locator('#volunteer-signup-live-status').textContent();
		assert.ok(signupLiveText && signupLiveText.trim().length > 0);

		// 2. /volunteer/new: Clone Event disclosure + cloneSearchError alert + cloneSuccess LiveStatusRegion
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/new',
					data
				});
			},
			{
				data: {
					currentUser: { id: 'organizer-1', email: 'organizer@example.org' },
					hostGroups: [],
					ownerGroupIds: [],
					eventTypes: [{ slug: 'ride', event_type: 'Ride Support', description: 'Support rides' }],
					sponsorshipGroupId: null
				}
			}
		);

		const cloneToggleBtn = page.getByRole('button', { name: /Clone Event|Hide Clone/i });
		assert.equal(await cloneToggleBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await cloneToggleBtn.getAttribute('aria-controls'), null);
		await cloneToggleBtn.click();
		assert.equal(await cloneToggleBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await cloneToggleBtn.getAttribute('aria-controls'),
			'volunteer-clone-search-panel'
		);
		assert.equal(await page.locator('#volunteer-clone-search-panel').count(), 1);

		// Trigger cloneSearchError (1 char < 2 chars) and verify role="alert"
		await page.locator('#volunteer-clone-search-panel input[type="search"]').fill('a');
		await page
			.locator('#volunteer-clone-search-panel')
			.getByRole('button', { name: /^Search$/i })
			.click();
		const cloneAlert = page.locator('#volunteer-clone-search-panel p[role="alert"]');
		await cloneAlert.waitFor();
		assert.equal(await cloneAlert.count(), 1);
		assert.match((await cloneAlert.textContent()) || '', /at least two characters/i);

		// Search and clone event -> verify LiveStatusRegion updates and visible text has no role="status"
		await page.locator('#volunteer-clone-search-panel input[type="search"]').fill('Bike');
		await page
			.locator('#volunteer-clone-search-panel')
			.getByRole('button', { name: /^Search$/i })
			.click();
		const cloneResultBtn = page
			.locator('#volunteer-clone-search-panel')
			.getByRole('button', { name: /Use this event|Clone/i })
			.first();
		await cloneResultBtn.click();

		await page.waitForFunction(() => {
			const region = document.getElementById('volunteer-clone-live-status');
			return Boolean(
				region && region.textContent && /Copied details from/.test(region.textContent)
			);
		});
		const visibleCloneStatusRole = await page.evaluate(() => {
			const visible = Array.from(document.querySelectorAll('header p')).find((node) =>
				/Copied details from/.test(node.textContent || '')
			);
			return visible ? visible.getAttribute('role') : 'missing';
		});
		assert.equal(
			visibleCloneStatusRole,
			null,
			'Visible cloneSuccess text must not duplicate role="status"'
		);

		// 3. CommunicationsStep: merge-tag disclosure + feedback.error alert + feedback.success LiveStatusRegion
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/volunteer/communications-step',
				data: {},
				componentProps: {
					showImmediateEmailOption: true,
					showScheduledEmailsSection: false,
					showCustomQuestionsSection: false,
					showAiComposer: true,
					volunteerCounts: {
						total: 5,
						approved: 5,
						pending: 0,
						waitlisted: 0,
						checkedIn: 0,
						declined: 0
					},
					eventDetails: { title: 'Spring Bike Valet', timezone: 'America/Phoenix' },
					eventEmails: []
				}
			});
		});

		const firstMergeToggle = page.locator('button[aria-label^="Toggle preview for "]').first();
		assert.equal(await firstMergeToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await firstMergeToggle.getAttribute('aria-controls'), null);
		await firstMergeToggle.click();
		assert.equal(await firstMergeToggle.getAttribute('aria-expanded'), 'true');
		const mergeControlsId = await firstMergeToggle.getAttribute('aria-controls');
		assert.ok(mergeControlsId && mergeControlsId.startsWith('merge-tag-preview-'));
		assert.equal(await page.locator(`#${mergeControlsId}`).count(), 1);
		await firstMergeToggle.click();
		assert.equal(await firstMergeToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await firstMergeToggle.getAttribute('aria-controls'), null);

		// Submit empty immediate email -> feedback.error exposes role="alert"
		await page.getByRole('button', { name: /Send email now/i }).click();
		const emailErrorAlert = page.locator('p[role="alert"]').first();
		assert.equal(await emailErrorAlert.count(), 1);
		assert.match((await emailErrorAlert.textContent()) || '', /Subject is required/i);

		// Fill subject and body -> send -> confirm dialog -> LiveStatusRegion announces success without visible role="status"
		await page.locator('#immediate-email-subject').fill('Shift meetup update');
		await page.locator('#immediate-email-body').fill('Meet at the north lawn tent at 8:30 AM.');
		await page.getByRole('button', { name: /Send email now/i }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Send email' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));

		await page.waitForFunction(() => {
			const region = document.querySelector('#app [role="status"][aria-live="polite"]');
			return Boolean(
				region && region.textContent && /Email sent to 5 volunteers\./.test(region.textContent)
			);
		});
		const visibleEmailSuccessRole = await page.evaluate(() => {
			const visible = Array.from(document.querySelectorAll('#app p')).find(
				(node) =>
					!node.classList.contains('sr-only') &&
					/Email sent to 5 volunteers\./.test(node.textContent || '')
			);
			return visible ? visible.getAttribute('role') : 'missing';
		});
		assert.equal(
			visibleEmailSuccessRole,
			null,
			'Visible feedback.success text must not duplicate role="status"'
		);
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

/**
 * Verify keyboard Tab focus metrics in dark, light, and forced-colors modes for a single control.
 *
 * @param {import('playwright').Page} page
 * @param {{
 *   selector: string,
 *   expectedWidth?: string,
 *   expectedOffset: string,
 *   wrapperSelector?: string | null,
 *   focusAnchorSelector?: string,
 *   label: string
 * }} options
 */
async function assertControlFocusAcrossModes(
	page,
	{
		selector,
		expectedWidth = '2px',
		expectedOffset,
		wrapperSelector = null,
		focusAnchorSelector = '#test-focus-anchor',
		label
	}
) {
	for (const themeClass of ['dark', '']) {
		await page.evaluate((cls) => {
			document.documentElement.className = cls;
		}, themeClass);
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator(focusAnchorSelector).first().focus();

		const unfocusedBorder = await page.evaluate(
			({ sel, wrapSel }) => {
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) return null;
				const borderTarget = wrapSel ? el.closest(wrapSel) : el;
				return borderTarget instanceof HTMLElement
					? getComputedStyle(borderTarget).borderTopColor
					: null;
			},
			{ sel: selector, wrapSel: wrapperSelector }
		);

		await tabIntoControl(page, selector);
		const metrics = await page.evaluate(
			({ sel, wrapSel }) => {
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) return null;
				const style = getComputedStyle(el);
				const borderTarget = wrapSel ? el.closest(wrapSel) : el;
				const borderStyle =
					borderTarget instanceof HTMLElement ? getComputedStyle(borderTarget) : null;
				return {
					isActive: document.activeElement === el,
					matchesFocusVisible: el.matches(':focus-visible'),
					outlineStyle: style.outlineStyle,
					outlineWidth: style.outlineWidth,
					outlineOffset: style.outlineOffset,
					borderTopColor: borderStyle ? borderStyle.borderTopColor : null
				};
			},
			{ sel: selector, wrapSel: wrapperSelector }
		);

		const mode = themeClass || 'light';
		assert.ok(metrics, `Expected metrics for ${label} (${mode})`);
		assert.equal(metrics.isActive, true, `Expected Tab focus on ${label} (${mode})`);
		assert.equal(
			metrics.matchesFocusVisible,
			true,
			`Expected :focus-visible on ${label} (${mode})`
		);
		assert.equal(metrics.outlineStyle, 'solid', `Expected solid outline on ${label} (${mode})`);
		assert.equal(
			metrics.outlineWidth,
			expectedWidth,
			`Expected ${expectedWidth} outline on ${label} (${mode})`
		);
		assert.equal(
			metrics.outlineOffset,
			expectedOffset,
			`Expected ${expectedOffset} outline-offset on ${label} (${mode})`
		);
		assert.notEqual(
			metrics.borderTopColor,
			unfocusedBorder,
			`Expected border transition on ${label} (${mode})`
		);
	}

	await page.emulateMedia({ forcedColors: 'active' });
	await tabIntoControl(page, selector);
	const forcedMetrics = await readFocusMetrics(page, selector, false);
	assert.ok(forcedMetrics, `Expected forced-colors metrics for ${label}`);
	assert.equal(forcedMetrics.isActive, true, `Expected Tab focus in forced-colors on ${label}`);
	assert.equal(
		forcedMetrics.matchesFocusVisible,
		true,
		`Expected :focus-visible in forced-colors on ${label}`
	);
	assert.equal(
		forcedMetrics.outlineStyle,
		'solid',
		`Expected solid outline in forced-colors on ${label}`
	);
	assert.equal(
		forcedMetrics.outlineWidth,
		expectedWidth,
		`Expected ${expectedWidth} outline in forced-colors on ${label}`
	);
	assert.equal(
		forcedMetrics.outlineOffset,
		expectedOffset,
		`Expected ${expectedOffset} outline-offset in forced-colors on ${label}`
	);
	await page.emulateMedia({ forcedColors: 'none' });
}

test('secondary location filters on /ride and /groups retain 2px solid focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// /ride with text-input State or region (country = '')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/ride', data });
			},
			{ data: RIDE_FIXTURE_DATA }
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="Country"]',
			expectedOffset: '2px',
			label: '/ride Country select'
		});
		await assertControlFocusAcrossModes(page, {
			selector: 'input[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/ride State or region input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: 'input[aria-label="City"]',
			expectedOffset: '2px',
			label: '/ride City input'
		});

		// /ride with select-dropdown State or region (country = 'US')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/ride', data });
			},
			{
				data: {
					...RIDE_FIXTURE_DATA,
					filters: { ...RIDE_FIXTURE_DATA.filters, country: 'US' }
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/ride State or region select'
		});

		// /groups with text-input State or region (country = '')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/groups', data });
			},
			{ data: GROUPS_FIXTURE_DATA }
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="Country"]',
			expectedOffset: '2px',
			label: '/groups Country select'
		});
		await assertControlFocusAcrossModes(page, {
			selector: 'input[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/groups State or region input'
		});

		// /groups with select-dropdown State or region (country = 'US')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/groups', data });
			},
			{
				data: {
					...GROUPS_FIXTURE_DATA,
					filters: { ...GROUPS_FIXTURE_DATA.filters, country: 'US' }
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/groups State or region select'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('GroupAssetShowcase and /groups/[slug]/assets search inputs retain 2px solid focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const sampleBuckets = [
			{
				slug: 'photos',
				label: 'Photos',
				description: 'Group ride photography',
				assets: [
					{
						id: 'asset-1',
						title: 'Tempe Saturday Rollout',
						description: 'Morning ride photo',
						href: 'https://3fp.org/photo.jpg'
					}
				]
			}
		];

		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-asset-showcase',
					componentProps
				});
			},
			{
				componentProps: {
					slug: 'tempe-bicycle-action-group',
					buckets: sampleBuckets
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: '#resource-search',
			expectedOffset: '-2px',
			wrapperSelector: 'div[class*="focus-within:border-primary-500"]',
			label: 'GroupAssetShowcase #resource-search'
		});

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/assets',
					data
				});
			},
			{
				data: {
					group: {
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						logo_url: ''
					},
					buckets: sampleBuckets,
					active_bucket: 'all',
					q: ''
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: '#group-asset-search',
			expectedOffset: '2px',
			label: '/groups/[slug]/assets #group-asset-search'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('CoordinatePinPicker and HostOrganizationSelector controls retain 2px solid focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/coordinate-pin-picker',
				componentProps: {
					regionLabel: 'Start location map',
					searchInputId: 'pin-picker-search',
					latitudeInputId: 'pin-picker-lat',
					longitudeInputId: 'pin-picker-lng'
				}
			});
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#pin-picker-search',
			expectedOffset: '-2px',
			label: 'CoordinatePinPicker search input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#pin-picker-lat',
			expectedOffset: '2px',
			label: 'CoordinatePinPicker Latitude input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#pin-picker-lng',
			expectedOffset: '2px',
			label: 'CoordinatePinPicker Longitude input'
		});

		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/host-organization-selector',
				componentProps: {
					inputId: 'host-org-search',
					hostGroups: [
						{
							id: 'grp-tbag',
							name: 'Tempe Bicycle Action Group',
							city: 'Tempe',
							state_region: 'AZ',
							isClaimed: true,
							canManage: false
						}
					],
					sponsorshipGroupId: 'grp-tbag'
				}
			});
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#host-org-search',
			expectedOffset: '-2px',
			wrapperSelector: 'div[class*="focus-within:border-primary-500"]',
			label: 'HostOrganizationSelector combobox input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#host-org-search-sponsorship-note',
			expectedOffset: '2px',
			label: 'HostOrganizationSelector sponsorship note textarea'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

const MERCH_STOREFRONT_ERROR_FIXTURE_DATA = {
	products: [],
	loadError: 'Unable to load store items right now.',
	isAdmin: false,
	printfulFulfillmentAvailable: true,
	user: null
};

const MERCH_ORDERS_FIXTURE_DATA = {
	authRequired: true,
	user: null,
	orders: [],
	guestOrder: null,
	guestLookupError: '',
	error: ''
};

const MERCH_CHECKOUT_FIXTURE_DATA = {
	canCheckout: true,
	canceled: false,
	loadError: '',
	printfulFulfillmentAvailable: true,
	stripePublishableKey: 'pk_test_merch_accessibility',
	fulfillmentMethods: [
		{
			id: 'method-usps-ship',
			name: 'USPS Shipping',
			shipping_speed_label: '3-5 business days',
			description: 'Shipped via USPS.',
			requires_address: true
		}
	],
	user: null
};

const MERCH_CHECKOUT_CART_SEED = [
	{
		variantId: 'variant-sticker-pack',
		productName: '3FP Sticker Pack',
		productImageUrl: '',
		variantName: 'Standard',
		optionValues: {},
		partnerProvider: 'manual',
		priceCents: 1200,
		quantity: 1
	}
];

test('/merch exposes role="alert" on data.loadError and /merch/orders retains 2px solid focus-visible outlines', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. /merch storefront data.loadError banner exposes role="alert"
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/merch', data });
			},
			{ data: MERCH_STOREFRONT_ERROR_FIXTURE_DATA }
		);

		const loadErrorRole = await page.evaluate(() => {
			const el = Array.from(document.querySelectorAll('div')).find(
				(node) => node.textContent?.trim() === 'Unable to load store items right now.'
			);
			return el instanceof HTMLElement ? el.getAttribute('role') : null;
		});
		assert.equal(loadErrorRole, 'alert', 'Expected role="alert" on /merch data.loadError banner');

		// 2. /merch/orders lookup fields retain 2px solid focus-visible outlines
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/merch/orders',
					data,
					form: null
				});
			},
			{ data: MERCH_ORDERS_FIXTURE_DATA }
		);

		const orderSelectors = ['#lookup_order_number', '#lookup_email'];

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of orderSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus:border-primary-500 transition on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of orderSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/merch/checkout retains 2px solid focus-visible outlines (including invalid fields) and announces quoteLoading and submitSuccess via LiveStatusRegion', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	let quoteDelayMs = 0;
	try {
		await page.route('**/api/merch/quote', async (route) => {
			if (quoteDelayMs > 0) {
				await new Promise((resolveDelay) => setTimeout(resolveDelay, quoteDelayMs));
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					quote: {
						quoteToken: 'qt_test_1',
						quoteVersion: 'qv_test_1',
						quoteExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
						currency: 'usd',
						subtotalCents: 1200,
						manualShippingCents: 500,
						printfulShippingCents: 0,
						shippingCents: 500,
						donationCents: 0,
						taxCents: 0,
						totalCents: 1700,
						manual: {
							selectedMethod: MERCH_CHECKOUT_FIXTURE_DATA.fulfillmentMethods[0]
						}
					}
				})
			});
		});

		await page.route('**/api/merch/create-payment-intent', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					paymentIntentId: 'pi_test_merch_a11y',
					clientSecret: 'pi_test_merch_a11y_secret',
					publishableKey: 'pk_test_merch_accessibility',
					connectedAccountId: 'acct_test_merch_a11y',
					returnUrl: 'http://127.0.0.1/merch/confirmation',
					amountCents: 1700,
					currency: 'usd',
					quoteVersion: 'qv_test_1',
					quoteExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
					quoteToken: 'qt_test_1'
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate((cartItems) => {
			window.localStorage.setItem('3fp_merch_cart_main', JSON.stringify(cartItems));
		}, MERCH_CHECKOUT_CART_SEED);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/merch/checkout', data });
			},
			{ data: MERCH_CHECKOUT_FIXTURE_DATA }
		);

		await page.locator('#customer_name').waitFor({ state: 'visible' });

		// 1. Verify pre-mounted LiveStatusRegion exists before status transitions
		const initialLiveRegion = await page.evaluate(() => {
			const el = document.getElementById('merch-checkout-live-status');
			if (!(el instanceof HTMLElement)) return null;
			return {
				role: el.getAttribute('role'),
				ariaLive: el.getAttribute('aria-live'),
				ariaAtomic: el.getAttribute('aria-atomic'),
				text: el.textContent?.trim() ?? ''
			};
		});
		assert.deepEqual(initialLiveRegion, {
			role: 'status',
			ariaLive: 'polite',
			ariaAtomic: 'true',
			text: ''
		});

		// 2. Verify Combobox.Trigger classes have focus-visible outline and no outline-none
		const triggerClasses = await page.evaluate(() => {
			const el = document.querySelector('button[aria-label="Toggle state options"]');
			return el instanceof HTMLElement ? el.className : '';
		});
		assert.ok(
			triggerClasses.includes('focus-visible:outline-2') &&
				triggerClasses.includes('focus-visible:outline-offset-2') &&
				triggerClasses.includes('focus-visible:outline-primary-500'),
			`Expected focus-visible outline classes on Combobox.Trigger, got: ${triggerClasses}`
		);
		assert.ok(
			!triggerClasses.includes('focus:outline-none') &&
				!triggerClasses.includes('focus-visible:outline-none'),
			`Expected no outline-none classes on Combobox.Trigger, got: ${triggerClasses}`
		);

		const checkoutFieldSelectors = [
			'#customer_name',
			'#customer_email',
			'#customer_phone',
			'#manual_method',
			'#line1',
			'#line2',
			'#city',
			'#state',
			'#postal',
			'#donation',
			'#notes'
		];

		// 3. Standard mode (dark and light): all 11 checkout fields render 2px solid outline with 2px offset
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of checkoutFieldSelectors) {
				await page.locator('#test-focus-anchor').focus();
				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		// 4. Forced-colors mode: all 11 checkout fields retain 2px solid outline with 2px offset
		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of checkoutFieldSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}
		await page.emulateMedia({ forcedColors: 'none' });

		// 5. Invalid #state and #postal keep border-error-500! and still render 2px solid focus outline
		await page.locator('#state').fill('ZZ');
		await page.locator('#state').blur();
		await page.locator('#postal').fill('123');
		await page.locator('#postal').blur();

		for (const selector of ['#state', '#postal']) {
			const invalidClassCheck = await page.evaluate((sel) => {
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) return null;
				return {
					hasErrorBorder: el.className.includes('border-error-500!'),
					ariaInvalid: el.getAttribute('aria-invalid')
				};
			}, selector);
			assert.deepEqual(
				invalidClassCheck,
				{ hasErrorBorder: true, ariaInvalid: 'true' },
				`Expected invalid state and border-error-500! on ${selector}`
			);

			await page.locator('#test-focus-anchor').focus();
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected invalid focus metrics on ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus on invalid ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible on invalid ${selector}`
			);
			assert.equal(metrics.outlineStyle, 'solid', `Expected solid outline on invalid ${selector}`);
			assert.equal(metrics.outlineWidth, '2px', `Expected 2px outline on invalid ${selector}`);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset on invalid ${selector}`
			);
		}

		// 6. LiveStatusRegion announces quoteLoading and submitSuccess while visual banners stay presentational
		await page.locator('#customer_name').fill('Jane Rider');
		await page.locator('#customer_email').fill('jane@example.com');
		await page.locator('#line1').fill('123 Main St');
		await page.locator('#city').fill('Portland');
		await page.locator('#state').fill('OR');
		await page.locator('#state').blur();
		await page.locator('#postal').fill('97201');
		await page.locator('#postal').blur();

		// Trigger a delayed quote refresh so quoteLoading stays active past the 300ms LiveStatusRegion debounce
		quoteDelayMs = 600;
		await page.locator('#donation').fill('5');

		await page.waitForFunction(
			() =>
				document.getElementById('merch-checkout-live-status')?.textContent?.trim() ===
				'Updating totals…',
			undefined,
			{ timeout: 5000 }
		);

		const loadingBannerSemantics = await page.evaluate(() => {
			const span = Array.from(document.querySelectorAll('span')).find(
				(node) => node.textContent?.trim() === 'Updating totals…'
			);
			const banner = span?.parentElement;
			const liveRegion = document.getElementById('merch-checkout-live-status');
			return {
				bannerRole: banner?.getAttribute('role') ?? null,
				bannerAriaLive: banner?.getAttribute('aria-live') ?? null,
				liveBusy: liveRegion?.getAttribute('aria-busy') ?? null
			};
		});
		assert.deepEqual(loadingBannerSemantics, {
			bannerRole: null,
			bannerAriaLive: null,
			liveBusy: 'true'
		});

		// Wait for quoteLoading to finish and live status to clear
		await page.waitForFunction(
			() =>
				document.getElementById('merch-checkout-live-status')?.textContent?.trim() === '' &&
				document.getElementById('merch-checkout-live-status')?.getAttribute('aria-busy') === null,
			undefined,
			{ timeout: 5000 }
		);

		quoteDelayMs = 0;

		// Submit checkout to load Stripe payment element and trigger submitSuccess
		const submitBtn = page
			.locator(
				'#merch-checkout-form button[type="submit"], button[form="merch-checkout-form"][type="submit"]'
			)
			.first();
		await submitBtn.click();

		try {
			await page.waitForFunction(
				() =>
					document.getElementById('merch-checkout-live-status')?.textContent?.trim() ===
					'Secure payment form loaded below.',
				undefined,
				{ timeout: 5000 }
			);
		} catch (error) {
			const debugState = await page.evaluate(() => ({
				liveText: document.getElementById('merch-checkout-live-status')?.textContent?.trim() ?? '',
				alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((el) =>
					el.textContent?.trim()
				),
				btnText: document
					.querySelector('button[form="merch-checkout-form"][type="submit"]')
					?.textContent?.trim()
			}));
			throw new Error(`submitSuccess not announced: ${JSON.stringify(debugState)}`, {
				cause: error
			});
		}

		const successBannerSemantics = await page.evaluate(() => {
			const span = Array.from(document.querySelectorAll('span')).find(
				(node) => node.textContent?.trim() === 'Secure payment form loaded below.'
			);
			const banner = span?.parentElement;
			return {
				bannerExists: Boolean(banner),
				bannerRole: banner?.getAttribute('role') ?? null,
				bannerAriaLive: banner?.getAttribute('aria-live') ?? null
			};
		});
		assert.deepEqual(successBannerSemantics, {
			bannerExists: true,
			bannerRole: null,
			bannerAriaLive: null
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('SMS phone inputs and /messages reply textarea retain focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.route('**/api/sms/preferences', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					preferences: {
						phone: '',
						status: 'paused',
						ride_reminders: false,
						admin_messages: false
					}
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. SmsInlineSection across lemon, violet, and surface tones
		const smsCategories = [
			{
				key: 'ride_reminders',
				label: 'Ride reminders',
				description: 'Get texts before upcoming rides.'
			}
		];
		/** @type {Record<string, string>} */
		const toneOutlineColors = {};
		for (const tone of ['lemon', 'violet', 'surface']) {
			await page.evaluate(
				async ({ componentProps }) => {
					await /** @type {any} */ (window).__mountRoute({
						pathname: '/__test/sms-inline-section',
						componentProps
					});
				},
				{
					componentProps: {
						tone,
						categories: smsCategories,
						selected: { ride_reminders: true },
						showPhoneInput: true
					}
				}
			);
			await assertControlFocusAcrossModes(page, {
				selector: 'input[type="tel"]',
				expectedWidth: '2px',
				expectedOffset: '2px',
				label: `SmsInlineSection (${tone}) phone input`
			});

			await page.evaluate(() => {
				document.documentElement.className = 'dark';
			});
			await tabIntoControl(page, 'input[type="tel"]');
			toneOutlineColors[tone] = await page.evaluate(() => {
				const el = document.querySelector('input[type="tel"]');
				return el instanceof HTMLElement ? getComputedStyle(el).outlineColor : '';
			});
		}
		assert.notEqual(
			toneOutlineColors.lemon,
			toneOutlineColors.violet,
			'Expected lemon tone phone input to use surface-950 contrast outline rather than primary-500'
		);
		assert.equal(
			toneOutlineColors.violet,
			toneOutlineColors.surface,
			'Expected violet and surface tones to share primary-500 outline color'
		);

		// 2. SmsPreferencesSheet mobile number input inside modal <dialog> (3px outline)
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/sms-preferences-sheet',
				componentProps: {}
			});
		});
		const openSheetButton = page.locator('button[aria-haspopup="dialog"]').first();
		await openSheetButton.waitFor({ state: 'visible' });
		await page.waitForFunction(() => {
			const btn = document.querySelector('button[aria-haspopup="dialog"]');
			return btn instanceof HTMLButtonElement && !btn.disabled;
		});
		await openSheetButton.click();
		await page.locator('dialog[open] input[role="switch"]').first().click();
		await page.locator('dialog[open] input[type="tel"]').waitFor({ state: 'visible' });

		await assertControlFocusAcrossModes(page, {
			selector: 'dialog[open] input[type="tel"]',
			expectedWidth: '3px',
			expectedOffset: '2px',
			focusAnchorSelector: 'dialog[open] input[role="switch"]',
			label: 'SmsPreferencesSheet phone input'
		});

		// 3. /messages reply textarea (#sms-reply)
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/messages',
					data
				});
			},
			{
				data: {
					currentUser: { id: 'admin-1', email: 'admin@3fp.org' },
					canManageSms: true,
					loadError: '',
					threads: [
						{
							id: 'thread-1',
							status: 'open',
							phone: '+14805550123',
							display_name: 'Alex Rider',
							last_activity_at: '2026-12-16T12:00:00Z',
							reply_eligibility: {
								can_reply: true,
								reason: 'eligible',
								subscription_status: 'active',
								required_category: 'admin_messages'
							},
							messages: [
								{
									id: 'msg-1',
									direction: 'inbound',
									body: 'What time do we roll out?',
									created_at: '2026-12-16T12:00:00Z'
								}
							]
						}
					]
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: '#sms-reply',
			expectedWidth: '2px',
			expectedOffset: '2px',
			label: '/messages #sms-reply textarea'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('GroupAssetManager, GroupSponsorshipQueue, and GroupNewsEditorForm retain focus-visible outlines and live save alerts', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. GroupAssetManager: 3 add-link inputs + shared updateAssetForm input
		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-asset-manager',
					componentProps
				});
			},
			{
				componentProps: {
					slug: 'tempe-bicycle-action-group',
					initialTab: 'links',
					buckets: [
						{ slug: 'photos', label: 'Photos', asset_count: 0, assets: [] },
						{
							slug: 'links',
							label: 'Links',
							asset_count: 1,
							assets: [
								{
									id: 'link-1',
									bucket_slug: 'links',
									title: 'Tempe Loop Map',
									description: 'Saturday morning route',
									external_url: 'https://3fp.org/routes/tempe-loop'
								}
							]
						},
						{ slug: 'files', label: 'Files', asset_count: 0, assets: [] }
					]
				}
			}
		);
		for (const control of [
			{ selector: '#add-link-title', label: 'GroupAssetManager #add-link-title' },
			{ selector: '#add-link-url', label: 'GroupAssetManager #add-link-url' },
			{ selector: '#add-link-description', label: 'GroupAssetManager #add-link-description' },
			{ selector: '#link-title-link-1', label: 'GroupAssetManager shared assetField input' }
		]) {
			await assertControlFocusAcrossModes(page, {
				selector: control.selector,
				expectedWidth: '2px',
				expectedOffset: '2px',
				label: control.label
			});
		}

		// 2. GroupSponsorshipQueue: decline-reason textarea
		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-sponsorship-queue',
					componentProps
				});
			},
			{
				componentProps: {
					groupSlug: 'tempe-bicycle-action-group',
					groupName: 'Tempe Bicycle Action Group',
					initialRequests: [
						{
							id: 'req-1',
							status: 'pending',
							activity_type: 'ride',
							activity_title: 'Canal Path Sunrise Ride',
							activity_url: '/ride/canal-path-sunrise-ride',
							starts_at: '2026-12-20T14:00:00Z',
							timezone: 'America/Phoenix',
							organizer_name: 'Sam Organizer'
						}
					]
				}
			}
		);
		await page.getByRole('button', { name: 'Decline' }).click();
		await assertControlFocusAcrossModes(page, {
			selector: '#decline-note-req-1',
			expectedWidth: '2px',
			expectedOffset: '2px',
			label: 'GroupSponsorshipQueue decline textarea'
		});

		// 3. GroupNewsEditorForm: role="alert" on form-error + AI tone select + borderless AI prompt textarea
		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-news-editor-form',
					componentProps
				});
			},
			{
				componentProps: {
					group: {
						id: 'group-1',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group'
					},
					values: {
						title: 'Winter Ride Schedule',
						summary: 'Updated start times for December.',
						bodyMarkdown: 'Meet at 7:30 AM.'
					},
					error: 'Unable to save news update. Please try again.'
				}
			}
		);

		const saveErrorBanner = page.locator('p.form-error[role="alert"]');
		assert.equal(
			await saveErrorBanner.count(),
			1,
			'Expected <p class="form-error" role="alert"> on GroupNewsEditorForm save error'
		);
		assert.equal(
			(await saveErrorBanner.textContent())?.trim(),
			'Unable to save news update. Please try again.'
		);

		await page.locator('button[aria-controls="news-ai-panel"]').click();
		await page.locator('#news-ai-panel select[aria-label="Draft tone"]').waitFor({
			state: 'visible'
		});

		await assertControlFocusAcrossModes(page, {
			selector: '#news-ai-panel select[aria-label="Draft tone"]',
			expectedWidth: '2px',
			expectedOffset: '2px',
			label: 'GroupNewsEditorForm AI tone select'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#news-ai-panel textarea[aria-label="Draft instructions"]',
			expectedWidth: '2px',
			expectedOffset: '-2px',
			wrapperSelector: '.ai-input-area',
			label: 'GroupNewsEditorForm AI prompt textarea'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

/**
 * Verify a control has no outline-none classes and renders a 2px solid focus-visible outline
 * across dark, light, and forced-colors: active modes.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @param {{ expectedOffset: string, checkParentBorder?: boolean, checkOwnBorder?: boolean, label: string }} options
 */
async function assertVolunteerControlFocusOutline(page, selector, options) {
	const className = await page.evaluate((sel) => {
		const el = document.querySelector(sel);
		return el instanceof HTMLElement ? el.className : null;
	}, selector);
	assert.notEqual(className, null, `Expected control ${options.label} (${selector}) to exist`);
	assert.equal(
		className?.includes('focus:outline-none') || className?.includes('focus-visible:outline-none'),
		false,
		`Expected ${options.label} to omit outline-none classes, got: ${className}`
	);

	for (const themeClass of ['dark', '']) {
		await page.evaluate((cls) => {
			document.documentElement.className = cls;
		}, themeClass);
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('#test-focus-anchor').focus();

		const unfocusedBorder = await page.evaluate(
			({ sel, inspectParent }) => {
				const el = document.querySelector(sel);
				const target = inspectParent ? el?.parentElement : el;
				return target instanceof HTMLElement ? getComputedStyle(target).borderTopColor : null;
			},
			{ sel: selector, inspectParent: Boolean(options.checkParentBorder) }
		);

		await tabIntoControl(page, selector);
		const metrics = await readFocusMetrics(page, selector, Boolean(options.checkParentBorder));
		assert.ok(metrics, `Expected metrics for ${options.label}`);
		assert.equal(metrics.isActive, true, `Expected Tab focus on ${options.label}`);
		assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${options.label}`);
		assert.equal(
			metrics.outlineStyle,
			'solid',
			`Expected solid outline on ${options.label} (${themeClass || 'light'})`
		);
		assert.equal(
			metrics.outlineWidth,
			'2px',
			`Expected 2px outline on ${options.label} (${themeClass || 'light'})`
		);
		assert.equal(
			metrics.outlineOffset,
			options.expectedOffset,
			`Expected ${options.expectedOffset} outline-offset on ${options.label} (${themeClass || 'light'})`
		);
		if (options.checkParentBorder) {
			assert.notEqual(
				metrics.parentBorderTopColor,
				unfocusedBorder,
				`Expected focus-within border transition on ${options.label} (${themeClass || 'light'})`
			);
		}
		if (options.checkOwnBorder) {
			assert.notEqual(
				metrics.borderTopColor,
				unfocusedBorder,
				`Expected focus border transition on ${options.label} (${themeClass || 'light'})`
			);
		}
	}

	await page.emulateMedia({ forcedColors: 'active' });
	await page.locator('#test-focus-anchor').focus();
	await tabIntoControl(page, selector);
	const forcedMetrics = await readFocusMetrics(page, selector, Boolean(options.checkParentBorder));
	assert.ok(forcedMetrics, `Expected forced-colors metrics for ${options.label}`);
	assert.equal(
		forcedMetrics.isActive,
		true,
		`Expected Tab focus in forced-colors on ${options.label}`
	);
	assert.equal(
		forcedMetrics.matchesFocusVisible,
		true,
		`Expected :focus-visible in forced-colors on ${options.label}`
	);
	assert.equal(
		forcedMetrics.outlineStyle,
		'solid',
		`Expected solid outline in forced-colors on ${options.label}`
	);
	assert.equal(
		forcedMetrics.outlineWidth,
		'2px',
		`Expected 2px outline in forced-colors on ${options.label}`
	);
	assert.equal(
		forcedMetrics.outlineOffset,
		options.expectedOffset,
		`Expected ${options.expectedOffset} outline-offset in forced-colors on ${options.label}`
	);
	await page.emulateMedia({ forcedColors: 'none' });
}

test('volunteer explorer, event form accordions, and management controls retain 2px solid focus-visible outlines in light, dark, and forced-colors modes and expose lookup live regions', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(
		Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();

	/** @type {(() => void) | null} */
	let releaseLookup = null;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.route('**/api/v1/volunteer-event-hosts**', async (route) => {
			await new Promise((resolveLookup) => {
				releaseLookup = () => resolveLookup(undefined);
			});
			await route.fulfill({
				status: 500,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Profile lookup unavailable' })
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. VolunteerEventsExplorer: 2 borderless search inputs + 2 filter selects (4 controls)
		await page.evaluate(
			async ({ start, end }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/volunteer-events-explorer',
					componentProps: {
						eventsData: [
							{
								id: 'ev-upcoming-1',
								slug: 'spring-bike-valet',
								title: 'Spring Bike Valet',
								summary: 'Park bikes safely at the festival.',
								event_start: start,
								event_end: end,
								timezone: 'America/Phoenix',
								location_name: 'Tempe Town Lake',
								location_address: 'Tempe, AZ',
								host_group_id: 'grp-1',
								event_type_slug: 'bike-valet',
								status: 'published'
							}
						],
						hostGroupsData: [{ id: 'grp-1', name: 'Tempe Bike Action Group', slug: 'tbag' }],
						eventTypesData: [{ slug: 'bike-valet', event_type: 'Bike Valet' }]
					}
				});
			},
			{ start: futureStart, end: futureEnd }
		);

		await assertVolunteerControlFocusOutline(
			page,
			'input[aria-label="Search volunteer opportunities"]',
			{
				expectedOffset: '-2px',
				checkParentBorder: true,
				label: 'VolunteerEventsExplorer keyword search'
			}
		);
		await assertVolunteerControlFocusOutline(page, 'input[aria-label="Filter by city and state"]', {
			expectedOffset: '-2px',
			checkParentBorder: true,
			label: 'VolunteerEventsExplorer location search'
		});
		await assertVolunteerControlFocusOutline(page, 'select[aria-label="Filter by host group"]', {
			expectedOffset: '2px',
			checkOwnBorder: true,
			label: 'VolunteerEventsExplorer host group select'
		});
		await assertVolunteerControlFocusOutline(page, 'select[aria-label="Filter by event type"]', {
			expectedOffset: '2px',
			checkOwnBorder: true,
			label: 'VolunteerEventsExplorer event type select'
		});

		// 2. VolunteerEventForm: 4 accordion <summary> controls
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/volunteer/new',
				data: {
					currentUser: { id: 'host-1', email: 'host@example.org' },
					hostGroups: [{ id: 'grp-1', name: 'Tempe Bike Action Group', slug: 'tbag' }],
					ownerGroupIds: ['grp-1'],
					eventTypes: [{ slug: 'bike-valet', event_type: 'Bike Valet', description: 'Bike valet' }],
					sponsorshipGroupId: null
				}
			});
		});

		for (const summarySelector of [
			'#section-capacity-rules > summary',
			'#section-roles-shifts > summary',
			'#section-signup-questions > summary',
			'#section-scheduled-reminders > summary'
		]) {
			await assertVolunteerControlFocusOutline(page, summarySelector, {
				expectedOffset: '-2px',
				label: `VolunteerEventForm ${summarySelector}`
			});
		}

		// 3. ManageFilterToolbar: 2 desktop controls + 3 mobile controls (5 controls)
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/manage-filter-toolbar',
				componentProps: {
					sticky: true,
					pills: [
						{ value: 'all', label: 'All (4)', tone: 'primary' },
						{ value: 'approved', label: 'Approved (3)', tone: 'success' }
					],
					selectedPill: 'all',
					pillGroupLabel: 'Filter by status',
					filters: [
						{
							id: 'activity',
							label: 'Activity',
							value: 'all',
							options: [
								{ value: 'all', label: 'All activities' },
								{ value: 'opp-1', label: 'Bike Valet' }
							]
						}
					],
					searchValue: '',
					searchPlaceholder: 'Search volunteers…',
					searchLabel: 'Search volunteers'
				}
			});
		});

		await assertVolunteerControlFocusOutline(
			page,
			'select[id$="-activity"]:not([id$="-mobile-activity"])',
			{
				expectedOffset: '2px',
				checkOwnBorder: true,
				label: 'ManageFilterToolbar desktop filter select'
			}
		);
		await assertVolunteerControlFocusOutline(
			page,
			'input[id$="-search"]:not([id$="-mobile-search"])',
			{
				expectedOffset: '2px',
				checkOwnBorder: true,
				label: 'ManageFilterToolbar desktop search input'
			}
		);

		await page.setViewportSize({ width: 375, height: 812 });
		await assertVolunteerControlFocusOutline(page, 'select[id$="-pill-select"]', {
			expectedOffset: '2px',
			checkOwnBorder: true,
			label: 'ManageFilterToolbar mobile status select'
		});
		await assertVolunteerControlFocusOutline(page, 'input[id$="-mobile-search"]', {
			expectedOffset: '2px',
			checkOwnBorder: true,
			label: 'ManageFilterToolbar mobile search input'
		});

		await page.locator('button[aria-controls$="-mobile-filters"]').click();
		await page.locator('select[id$="-mobile-activity"]').waitFor({ state: 'visible' });
		await assertVolunteerControlFocusOutline(page, 'select[id$="-mobile-activity"]', {
			expectedOffset: '2px',
			checkOwnBorder: true,
			label: 'ManageFilterToolbar mobile drawer filter select'
		});

		await page.setViewportSize({ width: 1280, height: 900 });

		// 4. SignupManagement: 6 add-volunteer controls + 1 shift reassignment select (7 controls) + lookup live regions
		await page.evaluate(
			async ({ start, end }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/signup-management',
					componentProps: {
						eventId: 'ev-manage-1',
						event: {
							id: 'ev-manage-1',
							title: 'Spring Bike Valet',
							timezone: 'America/Phoenix',
							event_start: start,
							event_end: end
						},
						activityFilters: [
							{ value: 'opp-1', label: 'Bike Valet' },
							{ value: 'opp-2', label: 'Course Marshal' }
						],
						shifts: [
							{
								id: 'shift-1',
								opportunityId: 'opp-1',
								opportunityTitle: 'Bike Valet',
								optionLabel: '8:00 AM – 10:00 AM',
								startsAt: start,
								timezone: 'America/Phoenix',
								capacity: 5
							},
							{
								id: 'shift-2',
								opportunityId: 'opp-2',
								opportunityTitle: 'Course Marshal',
								optionLabel: '10:00 AM – 12:00 PM',
								startsAt: end,
								timezone: 'America/Phoenix',
								capacity: 5
							}
						],
						volunteers: [
							{
								id: 'signup-1',
								signupId: 'signup-1',
								name: 'Alex Rider',
								email: 'alex@example.org',
								phone: '555-0199',
								status: 'approved',
								shiftIds: ['shift-1'],
								assignments: [
									{
										id: 'assign-1',
										shiftId: 'shift-1',
										status: 'approved',
										attended: false
									}
								]
							}
						]
					}
				});
			},
			{ start: futureStart, end: futureEnd }
		);

		await page.getByRole('button', { name: /Add Volunteer/i }).click();
		await page.locator('#add-email').waitFor({ state: 'visible' });

		for (const [selector, label] of [
			['#add-email', 'SignupManagement add-email'],
			['#add-name', 'SignupManagement add-name'],
			['#add-shift-activity', 'SignupManagement add-shift-activity'],
			['#add-shift-time', 'SignupManagement add-shift-time'],
			['#add-status', 'SignupManagement add-status'],
			['#add-phone', 'SignupManagement add-phone'],
			['select[aria-label="Reassign shift for Alex Rider"]', 'SignupManagement shift reassignment']
		]) {
			await assertVolunteerControlFocusOutline(page, selector, {
				expectedOffset: '2px',
				checkOwnBorder: true,
				label
			});
		}

		// Verify profile lookup loading (role="status" aria-live="polite") and error (role="alert")
		await page.locator('#add-email').fill('lookup-test@example.com');
		await page.locator('#add-email').blur();

		const lookupLoading = page.locator('p[role="status"][aria-live="polite"]', {
			hasText: 'Looking up profile…'
		});
		await lookupLoading.waitFor({ state: 'visible', timeout: 5000 });
		assert.equal(await lookupLoading.count(), 1);

		assert.ok(releaseLookup, 'Expected pending profile lookup request to intercept');
		/** @type {() => void} */ (releaseLookup)();
		releaseLookup = null;

		const lookupError = page.locator('p[role="alert"]', {
			hasText: 'Profile lookup unavailable'
		});
		await lookupError.waitFor({ state: 'visible', timeout: 5000 });
		assert.equal(await lookupError.count(), 1);

		// 5. EventHostManagement: add-host email input (1 control)
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/event-host-management',
				componentProps: {
					event: { id: 'ev-manage-1', host_user_id: 'host-1' },
					hosts: [],
					currentUser: { id: 'host-1' }
				}
			});
		});

		await assertVolunteerControlFocusOutline(
			page,
			'input[type="email"][placeholder="new.host@example.com"]',
			{
				expectedOffset: '2px',
				checkOwnBorder: true,
				label: 'EventHostManagement add-host email input'
			}
		);
	} finally {
		if (releaseLookup) /** @type {() => void} */ (releaseLookup)();
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

/**
 * Build a minimal microsite route fixture for advocacy or standard group microsites.
 *
 * @param {{ basePath: string; groupSlug: string; name: string; blocks: Array<Record<string, any>> }} options
 */
function buildMicrositeFixtureData({ basePath, groupSlug, name, blocks }) {
	const currentPage = {
		id: `${groupSlug}-page`,
		slug: 'home',
		title: name,
		is_home: true,
		blocks
	};
	return {
		basePath,
		currentPage,
		site: {
			basePath,
			siteUrl: `https://3fp.org${basePath}`,
			donationEnabled: true,
			group: {
				id: `group-${groupSlug}`,
				slug: groupSlug,
				name,
				city: 'Phoenix',
				state_region: 'AZ'
			},
			siteConfig: {
				site_title: name,
				site_tagline: 'Advocacy and community rides',
				hero_style: 'immersive',
				panel_style: 'glass',
				panel_tone: 'surface',
				site_pages: [currentPage],
				page_blocks: blocks
			},
			storyParagraphs: [],
			announcementIsActive: false,
			assetBuckets: [
				{
					id: 'bucket-links',
					name: 'Resources',
					link_assets: [
						{
							id: 'link-1',
							title: 'Safe Passing Guide',
							href: 'https://3fp.org/learn/safe-passing-laws',
							description: 'Overview of state safe passing laws.'
						}
					],
					file_assets: []
				}
			]
		}
	};
}

/**
 * Inspect computed focus outline on the active input and optional containing search shell.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @param {string | null} shellSelector
 */
async function readInputOrShellFocusMetrics(page, selector, shellSelector) {
	return page.evaluate(
		({ sel, shellSel }) => {
			const el = document.querySelector(sel);
			if (!(el instanceof HTMLElement)) return null;
			const inputStyle = getComputedStyle(el);
			const shellEl = shellSel ? el.closest(shellSel) : null;
			const shellStyle = shellEl instanceof HTMLElement ? getComputedStyle(shellEl) : null;
			return {
				isActive: document.activeElement === el,
				matchesFocusVisible: el.matches(':focus-visible'),
				inputOutlineStyle: inputStyle.outlineStyle,
				inputOutlineWidth: inputStyle.outlineWidth,
				shellOutlineStyle: shellStyle ? shellStyle.outlineStyle : null,
				shellOutlineWidth: shellStyle ? shellStyle.outlineWidth : null
			};
		},
		{ sel: selector, shellSel: shellSelector }
	);
}

test('microsite donation controls expose accessible labels and aria-pressed state, and donation, laws search, and assets search inputs preserve focus outlines in default and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const micrositeVariants = [
			{
				label: 'advocacy',
				expectAdvocacyClass: true,
				basePath: '/3feetplease',
				mainPathname: '/3feetplease/get-involved',
				assetsPathname: '/3feetplease/assets',
				groupSlug: '3-feet-please',
				name: '3 Feet Please'
			},
			{
				label: 'standard',
				expectAdvocacyClass: false,
				basePath: '/desert-riders',
				mainPathname: '/desert-riders',
				assetsPathname: '/desert-riders/assets',
				groupSlug: 'desert-riders',
				name: 'Desert Riders'
			}
		];

		for (const variant of micrositeVariants) {
			const mainData = buildMicrositeFixtureData({
				basePath: variant.basePath,
				groupSlug: variant.groupSlug,
				name: variant.name,
				blocks: [
					{
						id: 'donate-block-1',
						type: 'donation',
						title: 'Support our work',
						body: 'Every contribution funds safer streets.'
					},
					{
						id: 'laws-block-1',
						type: 'law_directory',
						title: 'State safe passing laws',
						body: 'Search passing distance laws by state.'
					}
				]
			});

			await page.evaluate(
				async ({ pathname, data }) => {
					await /** @type {any} */ (window).__mountRoute({ pathname, data });
				},
				{ pathname: variant.mainPathname, data: mainData }
			);

			const hasAdvocacyClass = await page.evaluate(() =>
				Boolean(document.querySelector('.microsite-page')?.classList.contains('site-advocacy'))
			);
			assert.equal(
				hasAdvocacyClass,
				variant.expectAdvocacyClass,
				`Expected site-advocacy class=${variant.expectAdvocacyClass} (${variant.label})`
			);

			// 1. Verify donation preset group semantics, aria-pressed state, label association, and aria-hidden currency
			const initialDonationSemantics = await page.evaluate(() => {
				const presetsGroup = document.querySelector('.donate-presets');
				const buttons = Array.from(document.querySelectorAll('.donate-preset')).map((btn) => ({
					text: btn.textContent?.trim() ?? '',
					ariaPressed: btn.getAttribute('aria-pressed')
				}));
				const input = document.querySelector('input.donate-input');
				const labels =
					input instanceof HTMLInputElement
						? Array.from(input.labels ?? []).map((lbl) => lbl.textContent?.trim() ?? '')
						: [];
				const currency = document.querySelector('.donate-currency');
				return {
					groupRole: presetsGroup?.getAttribute('role') ?? null,
					groupAriaLabel: presetsGroup?.getAttribute('aria-label') ?? null,
					buttons,
					inputId: input instanceof HTMLInputElement ? input.id : '',
					labels,
					currencyAriaHidden: currency?.getAttribute('aria-hidden') ?? null
				};
			});

			assert.equal(
				initialDonationSemantics.groupRole,
				'group',
				`Expected role="group" on .donate-presets (${variant.label})`
			);
			assert.equal(
				initialDonationSemantics.groupAriaLabel,
				'Preset donation amounts',
				`Expected aria-label on .donate-presets (${variant.label})`
			);
			assert.deepEqual(
				initialDonationSemantics.buttons,
				[
					{ text: '$10', ariaPressed: 'false' },
					{ text: '$25', ariaPressed: 'true' },
					{ text: '$50', ariaPressed: 'false' },
					{ text: '$100', ariaPressed: 'false' }
				],
				`Expected initial aria-pressed states on .donate-preset (${variant.label})`
			);
			assert.ok(
				initialDonationSemantics.inputId.includes('donate-block-1'),
				`Expected block-scoped id on input.donate-input (${variant.label})`
			);
			assert.deepEqual(
				initialDonationSemantics.labels,
				['Donation amount (USD)'],
				`Expected associated Donation amount (USD) label on input.donate-input (${variant.label})`
			);
			assert.equal(
				initialDonationSemantics.currencyAriaHidden,
				'true',
				`Expected aria-hidden="true" on .donate-currency (${variant.label})`
			);

			// Clicking $50 updates aria-pressed, and entering a custom amount clears all preset aria-pressed states
			await page.locator('.donate-preset', { hasText: '$50' }).click();
			const afterPresetClick = await page.evaluate(() =>
				Array.from(document.querySelectorAll('.donate-preset')).map((btn) =>
					btn.getAttribute('aria-pressed')
				)
			);
			assert.deepEqual(
				afterPresetClick,
				['false', 'false', 'true', 'false'],
				`Expected $50 preset to report aria-pressed="true" (${variant.label})`
			);

			await page.locator('input.donate-input').fill('75');
			const afterCustomInput = await page.evaluate(() =>
				Array.from(document.querySelectorAll('.donate-preset')).map((btn) =>
					btn.getAttribute('aria-pressed')
				)
			);
			assert.deepEqual(
				afterCustomInput,
				['false', 'false', 'false', 'false'],
				`Expected all presets to report aria-pressed="false" for custom amount (${variant.label})`
			);

			// 2. Verify keyboard Tab focus outlines on input.donate-input and .laws-directory-search input
			const mainFocusTargets = [
				{ selector: 'input.donate-input', shellSelector: null },
				{ selector: '.laws-directory-search input', shellSelector: '.laws-directory-search' }
			];

			for (const colorMode of ['light', 'dark']) {
				await page.evaluate((mode) => {
					document.documentElement.dataset.colorMode = mode;
					document.documentElement.className = mode === 'dark' ? 'dark' : '';
				}, colorMode);
				await page.emulateMedia({ forcedColors: 'none' });

				for (const target of mainFocusTargets) {
					await page.locator('#test-focus-anchor').focus();
					await tabIntoControl(page, target.selector);
					const metrics = await readInputOrShellFocusMetrics(
						page,
						target.selector,
						target.shellSelector
					);
					assert.ok(metrics, `Expected focus metrics for ${target.selector} (${variant.label})`);
					assert.equal(
						metrics.isActive,
						true,
						`Expected Tab focus on ${target.selector} (${variant.label}, ${colorMode})`
					);
					assert.equal(
						metrics.matchesFocusVisible,
						true,
						`Expected :focus-visible on ${target.selector} (${variant.label}, ${colorMode})`
					);
					const hasVisibleOutline =
						(metrics.inputOutlineStyle !== 'none' && metrics.inputOutlineWidth !== '0px') ||
						(metrics.shellOutlineStyle !== null &&
							metrics.shellOutlineStyle !== 'none' &&
							metrics.shellOutlineWidth !== '0px');
					assert.equal(
						hasVisibleOutline,
						true,
						`Expected visible focus outline on ${target.selector} or its shell (${variant.label}, ${colorMode}): ${JSON.stringify(metrics)}`
					);
				}
			}

			await page.emulateMedia({ forcedColors: 'active' });
			for (const target of mainFocusTargets) {
				await page.locator('#test-focus-anchor').focus();
				await tabIntoControl(page, target.selector);
				const metrics = await readInputOrShellFocusMetrics(
					page,
					target.selector,
					target.shellSelector
				);
				assert.ok(
					metrics,
					`Expected forced-colors metrics for ${target.selector} (${variant.label})`
				);
				assert.equal(
					metrics.isActive,
					true,
					`Expected Tab focus in forced-colors on ${target.selector} (${variant.label})`
				);
				assert.equal(
					metrics.matchesFocusVisible,
					true,
					`Expected :focus-visible in forced-colors on ${target.selector} (${variant.label})`
				);
				const hasVisibleOutline =
					(metrics.inputOutlineStyle !== 'none' && metrics.inputOutlineWidth !== '0px') ||
					(metrics.shellOutlineStyle !== null &&
						metrics.shellOutlineStyle !== 'none' &&
						metrics.shellOutlineWidth !== '0px');
				assert.equal(
					hasVisibleOutline,
					true,
					`Expected visible forced-colors outline on ${target.selector} or its shell (${variant.label}): ${JSON.stringify(metrics)}`
				);
			}
			await page.emulateMedia({ forcedColors: 'none' });

			// 3. Mount microsite assets route and verify #assets-search focus outline in standard and forced-colors modes
			await page.evaluate(
				async ({ pathname, data }) => {
					await /** @type {any} */ (window).__mountRoute({ pathname, data });
				},
				{ pathname: variant.assetsPathname, data: mainData }
			);

			for (const colorMode of ['light', 'dark']) {
				await page.evaluate((mode) => {
					document.documentElement.dataset.colorMode = mode;
					document.documentElement.className = mode === 'dark' ? 'dark' : '';
				}, colorMode);
				await page.emulateMedia({ forcedColors: 'none' });

				await page.locator('#test-focus-anchor').focus();
				await tabIntoControl(page, '#assets-search');
				const metrics = await readInputOrShellFocusMetrics(page, '#assets-search', '.search-shell');
				assert.ok(metrics, `Expected focus metrics for #assets-search (${variant.label})`);
				assert.equal(
					metrics.isActive,
					true,
					`Expected Tab focus on #assets-search (${variant.label}, ${colorMode})`
				);
				assert.equal(
					metrics.matchesFocusVisible,
					true,
					`Expected :focus-visible on #assets-search (${variant.label}, ${colorMode})`
				);
				const hasVisibleOutline =
					(metrics.inputOutlineStyle !== 'none' && metrics.inputOutlineWidth !== '0px') ||
					(metrics.shellOutlineStyle !== null &&
						metrics.shellOutlineStyle !== 'none' &&
						metrics.shellOutlineWidth !== '0px');
				assert.equal(
					hasVisibleOutline,
					true,
					`Expected visible focus outline on #assets-search (${variant.label}, ${colorMode}): ${JSON.stringify(metrics)}`
				);
			}

			await page.emulateMedia({ forcedColors: 'active' });
			await page.locator('#test-focus-anchor').focus();
			await tabIntoControl(page, '#assets-search');
			const forcedAssetsMetrics = await readInputOrShellFocusMetrics(
				page,
				'#assets-search',
				'.search-shell'
			);
			assert.ok(
				forcedAssetsMetrics,
				`Expected forced-colors metrics for #assets-search (${variant.label})`
			);
			assert.equal(
				forcedAssetsMetrics.isActive,
				true,
				`Expected Tab focus in forced-colors on #assets-search (${variant.label})`
			);
			assert.equal(
				forcedAssetsMetrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on #assets-search (${variant.label})`
			);
			const hasForcedAssetsOutline =
				(forcedAssetsMetrics.inputOutlineStyle !== 'none' &&
					forcedAssetsMetrics.inputOutlineWidth !== '0px') ||
				(forcedAssetsMetrics.shellOutlineStyle !== null &&
					forcedAssetsMetrics.shellOutlineStyle !== 'none' &&
					forcedAssetsMetrics.shellOutlineWidth !== '0px');
			assert.equal(
				hasForcedAssetsOutline,
				true,
				`Expected visible forced-colors outline on #assets-search (${variant.label}): ${JSON.stringify(forcedAssetsMetrics)}`
			);
			await page.emulateMedia({ forcedColors: 'none' });
		}
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

const GROUP_MEMBERSHIP_FIXTURE_DATA = {
	group: {
		id: 'group-tbag-1',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safer streets in Tempe'
	},
	is_claimed: true,
	current_user_id: 'member-user-1',
	current_user_email: 'rider@example.org',
	current_user_profile: {
		full_name: '',
		email: '',
		phone: ''
	},
	turnstile_enabled: false,
	my_memberships: [],
	my_applications: [],
	my_tier_change_requests: [],
	has_stripe_subscription: false,
	program_data: {
		program: {
			id: 'prog-tbag-1',
			enabled: true,
			access_mode: 'private_request',
			contribution_mode: 'donation',
			default_tier_id: 'tier-custom',
			cta_label: 'Join',
			policy_markdown: 'Be respectful on group rides.',
			policy_version: 1
		},
		tiers: [
			{
				id: 'tier-custom',
				name: 'Community Supporter',
				description: 'Choose your own contribution amount.',
				monthly_amount_cents: 1000,
				annual_amount_cents: 10000,
				allow_custom_amount: true,
				min_amount_cents: 500,
				is_active: true,
				is_default: true,
				billing_type: 'recurring',
				sort_order: 0
			}
		],
		form_fields: [
			{
				id: 'cf-text',
				field_type: 'text',
				label: 'Neighborhood',
				help_text: 'Where do you usually ride?',
				required: false,
				active: true,
				sort_order: 10
			},
			{
				id: 'cf-select',
				field_type: 'select',
				label: 'Preferred Ride Pace',
				required: false,
				active: true,
				sort_order: 20,
				options_json: ['Casual', 'Moderate', 'Brisk']
			},
			{
				id: 'cf-textarea',
				field_type: 'textarea',
				label: 'Volunteer Interests',
				required: false,
				active: true,
				sort_order: 30
			}
		],
		stripe_connection: null
	}
};

const GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA = {
	slug: 'tempe-bicycle-action-group',
	program_data: {
		group: {
			id: 'group-tbag-1',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		},
		program: {
			id: 'prog-tbag-1',
			enabled: true,
			access_mode: 'private_request',
			contribution_mode: 'donation',
			default_tier_id: 'tier-1',
			cta_label: 'Join',
			policy_markdown: 'Be respectful on group rides.',
			policy_version: 1
		},
		tiers: [
			{
				id: 'tier-1',
				name: 'Supporter',
				description: 'Monthly supporter tier',
				monthly_amount_cents: 1000,
				annual_amount_cents: 10000,
				allow_custom_amount: true,
				min_amount_cents: 500,
				is_active: true,
				is_default: true,
				sort_order: 0
			}
		],
		form_fields: [],
		stripe_connection: null
	},
	members: [
		{
			id: 'mem-1',
			status: 'active',
			source: 'manual',
			created_at: '2026-01-15T12:00:00Z',
			profile: {
				full_name: 'Sam Cyclist',
				email: 'sam@example.org',
				phone: '555-0100'
			},
			tier: {
				id: 'tier-1',
				name: 'Supporter'
			}
		}
	],
	applications: [
		{
			id: 'app-1',
			status: 'submitted',
			submitted_at: '2026-02-01T12:00:00Z',
			policy_version_accepted: 1,
			applicant_profile: {
				full_name: 'Pat Applicant',
				email: 'pat@example.org',
				phone: '555-0199'
			},
			selected_tier: {
				id: 'tier-1',
				name: 'Supporter'
			},
			answers: []
		}
	]
};

/**
 * Measure computed outline and border metrics for a focused control and an explicit wrapper selector.
 *
 * @param {import('playwright').Page} page
 * @param {string} inputSelector
 * @param {string} wrapperSelector
 */
async function readWrappedFocusMetrics(page, inputSelector, wrapperSelector) {
	return page.evaluate(
		({ inputSel, wrapperSel }) => {
			const inputEl = document.querySelector(inputSel);
			const wrapperEl = document.querySelector(wrapperSel);
			if (!(inputEl instanceof HTMLElement) || !(wrapperEl instanceof HTMLElement)) return null;
			const inputStyle = getComputedStyle(inputEl);
			const wrapperStyle = getComputedStyle(wrapperEl);
			return {
				isActive: document.activeElement === inputEl,
				matchesFocusVisible: inputEl.matches(':focus-visible'),
				inputOutlineStyle: inputStyle.outlineStyle,
				inputOutlineWidth: inputStyle.outlineWidth,
				wrapperOutlineStyle: wrapperStyle.outlineStyle,
				wrapperOutlineWidth: wrapperStyle.outlineWidth,
				wrapperOutlineOffset: wrapperStyle.outlineOffset,
				wrapperBorderTopColor: wrapperStyle.borderTopColor
			};
		},
		{ inputSel: inputSelector, wrapperSel: wrapperSelector }
	);
}

test('/groups/[slug]/membership controls and custom-amount wrapper render 2px solid focus-visible outlines in standard and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.addStyleTag({ content: '* { transition: none !important; }' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/membership',
					data
				});
			},
			{ data: GROUP_MEMBERSHIP_FIXTURE_DATA }
		);

		await page.locator('#membership-contact-name').waitFor({ state: 'visible' });

		const standaloneSelectors = [
			'#membership-contact-name',
			'#membership-contact-email',
			'#membership-contact-phone',
			'#custom-field-cf-text',
			'#custom-field-cf-select',
			'#custom-field-cf-textarea'
		];

		// 1. Standard mode (dark and light): standalone fields + wrapped .custom-input
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of standaloneSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus border-color shift on ${selector} (${themeClass || 'light'})`
				);
			}

			await page.locator('#test-focus-anchor').focus();
			const unfocusedWrapperBorder = await page.evaluate(() => {
				const el = document.querySelector('.custom-amount-input');
				return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
			});

			await tabIntoControl(page, '.custom-input');
			const customMetrics = await readWrappedFocusMetrics(
				page,
				'.custom-input',
				'.custom-amount-input'
			);
			assert.ok(customMetrics, 'Expected custom amount wrapper metrics');
			assert.equal(customMetrics.isActive, true, 'Expected Tab focus on .custom-input');
			assert.equal(
				customMetrics.matchesFocusVisible,
				true,
				'Expected :focus-visible on .custom-input'
			);
			assert.equal(
				customMetrics.inputOutlineStyle,
				'none',
				`Expected no double outline on inner .custom-input (${themeClass || 'light'})`
			);
			assert.equal(
				customMetrics.wrapperOutlineStyle,
				'solid',
				`Expected solid outline on .custom-amount-input (${themeClass || 'light'})`
			);
			assert.equal(
				customMetrics.wrapperOutlineWidth,
				'2px',
				`Expected 2px outline on .custom-amount-input (${themeClass || 'light'})`
			);
			assert.equal(
				customMetrics.wrapperOutlineOffset,
				'2px',
				`Expected 2px outline-offset on .custom-amount-input (${themeClass || 'light'})`
			);
			assert.notEqual(
				customMetrics.wrapperBorderTopColor,
				unfocusedWrapperBorder,
				`Expected focus-within border shift on .custom-amount-input (${themeClass || 'light'})`
			);
		}

		// 2. Forced-colors mode: all standalone fields and .custom-amount-input retain 2px solid outline
		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of standaloneSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}

		await tabIntoControl(page, '.custom-input');
		const forcedCustomMetrics = await readWrappedFocusMetrics(
			page,
			'.custom-input',
			'.custom-amount-input'
		);
		assert.ok(forcedCustomMetrics, 'Expected forced-colors metrics for .custom-amount-input');
		assert.equal(
			forcedCustomMetrics.isActive,
			true,
			'Expected Tab focus in forced-colors on .custom-input'
		);
		assert.equal(
			forcedCustomMetrics.inputOutlineStyle,
			'none',
			'Expected no double outline on inner .custom-input in forced-colors'
		);
		assert.equal(
			forcedCustomMetrics.wrapperOutlineStyle,
			'solid',
			'Expected solid outline on .custom-amount-input in forced-colors'
		);
		assert.equal(
			forcedCustomMetrics.wrapperOutlineWidth,
			'2px',
			'Expected 2px outline on .custom-amount-input in forced-colors'
		);
		assert.equal(
			forcedCustomMetrics.wrapperOutlineOffset,
			'2px',
			'Expected 2px outline-offset on .custom-amount-input in forced-colors'
		);

		// 3. Mouse clicks shift border-color without double outlines on wrapper
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('#test-focus-anchor').focus();
		const unfocusedNameBorder = await page.evaluate(() => {
			const el = document.querySelector('#membership-contact-name');
			return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
		});
		await page.locator('#membership-contact-name').click();
		const clickedNameMetrics = await readFocusMetrics(page, '#membership-contact-name', false);
		assert.ok(clickedNameMetrics, 'Expected clicked name metrics');
		assert.equal(clickedNameMetrics.isActive, true);
		assert.notEqual(
			clickedNameMetrics.borderTopColor,
			unfocusedNameBorder,
			'Expected mouse click to shift border-color on #membership-contact-name'
		);

		await page.locator('#test-focus-anchor').focus();
		const unfocusedCustomBorder = await page.evaluate(() => {
			const el = document.querySelector('.custom-amount-input');
			return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
		});
		await page.locator('.custom-input').click();
		const clickedCustomMetrics = await readWrappedFocusMetrics(
			page,
			'.custom-input',
			'.custom-amount-input'
		);
		assert.ok(clickedCustomMetrics, 'Expected clicked custom input metrics');
		assert.equal(clickedCustomMetrics.isActive, true);
		assert.equal(
			clickedCustomMetrics.inputOutlineStyle,
			'none',
			'Expected no inner outline on mouse click of .custom-input'
		);
		assert.notEqual(
			clickedCustomMetrics.wrapperBorderTopColor,
			unfocusedCustomBorder,
			'Expected mouse click to shift border-color on .custom-amount-input'
		);
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/groups/[slug]/manage/membership controls and price-field wrappers render 2px solid focus-visible outlines in standard and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.addStyleTag({ content: '* { transition: none !important; }' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/membership',
					data
				});
			},
			{ data: GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA }
		);

		await page.locator('input[aria-label="Search members"]').waitFor({ state: 'visible' });

		// Ensure the pending application row is expanded so .review-notes-textarea is mounted
		const reviewTextarea = page.locator('#review-notes-app-1');
		if (!(await reviewTextarea.isVisible())) {
			await page
				.locator('[data-testid="membership-application-row"] button.application-row-header')
				.first()
				.click();
			await reviewTextarea.waitFor({ state: 'visible' });
		}

		const membersViewSelectors = [
			'input[aria-label="Search members"]',
			'select[aria-label="Filter members by status"]',
			'#review-notes-app-1',
			'#manual-email',
			'#manual-name',
			'#manual-tier',
			'#manual-status'
		];

		// 1. Members view: standard (dark & light) and forced-colors
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of membersViewSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus border-color shift on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of membersViewSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}

		// 2. Switch to Program and Tiers view
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('#membership-tab-program').click();
		await page.locator('#setting-cta').waitFor({ state: 'visible' });

		const programStandaloneSelectors = [
			'#setting-access',
			'#setting-contribution',
			'#setting-default-tier',
			'#setting-cta',
			'input[aria-label="Tier name for Supporter"]',
			'input[aria-label="New tier name"]',
			'textarea[aria-label="Membership policy"]'
		];

		const priceFieldPairs = [
			{
				input: '#tier-tier-1-monthly-price',
				wrapper: '.price-field:has(#tier-tier-1-monthly-price)'
			},
			{
				input: '#new-tier-monthly-price',
				wrapper: '.price-field:has(#new-tier-monthly-price)'
			}
		];

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of programStandaloneSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus border-color shift on ${selector} (${themeClass || 'light'})`
				);
			}

			for (const pair of priceFieldPairs) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedWrapperBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, pair.wrapper);

				await tabIntoControl(page, pair.input);
				const metrics = await readWrappedFocusMetrics(page, pair.input, pair.wrapper);
				assert.ok(metrics, `Expected price-field metrics for ${pair.input}`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${pair.input}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${pair.input}`);
				assert.equal(
					metrics.inputOutlineStyle,
					'none',
					`Expected no double outline on inner ${pair.input} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.wrapperOutlineStyle,
					'solid',
					`Expected solid outline on ${pair.wrapper} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.wrapperOutlineWidth,
					'2px',
					`Expected 2px outline on ${pair.wrapper} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.wrapperOutlineOffset,
					'2px',
					`Expected 2px outline-offset on ${pair.wrapper} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.wrapperBorderTopColor,
					unfocusedWrapperBorder,
					`Expected focus-within border shift on ${pair.wrapper} (${themeClass || 'light'})`
				);
			}
		}

		// 3. Forced-colors mode on Program and Tiers view
		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of programStandaloneSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}

		for (const pair of priceFieldPairs) {
			await tabIntoControl(page, pair.input);
			const metrics = await readWrappedFocusMetrics(page, pair.input, pair.wrapper);
			assert.ok(metrics, `Expected forced-colors price-field metrics for ${pair.input}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${pair.input}`);
			assert.equal(
				metrics.inputOutlineStyle,
				'none',
				`Expected no double outline on inner ${pair.input} in forced-colors`
			);
			assert.equal(
				metrics.wrapperOutlineStyle,
				'solid',
				`Expected solid outline on ${pair.wrapper} in forced-colors`
			);
			assert.equal(
				metrics.wrapperOutlineWidth,
				'2px',
				`Expected 2px outline on ${pair.wrapper} in forced-colors`
			);
			assert.equal(
				metrics.wrapperOutlineOffset,
				'2px',
				`Expected 2px outline-offset on ${pair.wrapper} in forced-colors`
			);
		}

		// 4. Mouse click on price input shifts wrapper border without double outlines
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('#test-focus-anchor').focus();
		const unfocusedPriceBorder = await page.evaluate(() => {
			const el = document.querySelector('.price-field:has(#tier-tier-1-monthly-price)');
			return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
		});
		await page.locator('#tier-tier-1-monthly-price').click();
		const clickedPriceMetrics = await readWrappedFocusMetrics(
			page,
			'#tier-tier-1-monthly-price',
			'.price-field:has(#tier-tier-1-monthly-price)'
		);
		assert.ok(clickedPriceMetrics, 'Expected clicked price metrics');
		assert.equal(clickedPriceMetrics.isActive, true);
		assert.equal(
			clickedPriceMetrics.inputOutlineStyle,
			'none',
			'Expected no inner outline on mouse click of .tier-input.price'
		);
		assert.notEqual(
			clickedPriceMetrics.wrapperBorderTopColor,
			unfocusedPriceBorder,
			'Expected mouse click to shift border-color on .price-field'
		);
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('Group Social Studio preserves 2px focus-visible outlines, live-region roles, input labels, and toggle group states', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const slug = 'tempe-bicycle-action-group';
	const now = new Date();
	const tomorrowNoon = new Date(now.getTime() + 24 * 3600_000);
	const svgPoster =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#1e293b"/></svg>'
		);

	const socialFixture = {
		group: {
			id: 'group-1',
			slug,
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US'
		},
		accounts: [
			{
				id: 'conn-fb',
				platform: 'facebook',
				account_name: 'Tempe Bicycle Action Group',
				status: 'active',
				connected_at: now.toISOString()
			},
			{
				id: 'conn-ig',
				platform: 'instagram',
				account_name: '@tempebikeaction',
				status: 'active',
				connected_at: now.toISOString()
			}
		],
		pending_connections: []
	};

	const postsFixture = [
		{
			id: 'post-scheduled-1',
			status: 'scheduled',
			post_target: 'page',
			platforms: ['facebook', 'instagram'],
			caption: 'Join our Tuesday evening social ride from Tempe Beach Park.',
			scheduled_for: tomorrowNoon.toISOString(),
			media: [{ url: svgPoster, file_name: 'ride-flyer.png', mime_type: 'image/png' }]
		}
	];

	const commentsFixture = [
		{
			id: 'comment-1',
			platform: 'instagram',
			author_name: 'East Valley Rider',
			body: 'Where is the meetup spot for cargo bikes?',
			commented_at: new Date(now.getTime() - 3600_000).toISOString(),
			can_reply: true,
			post: {
				id: 'post-scheduled-1',
				origin: 'group_social_post',
				caption: 'Tuesday evening social ride.',
				image_url: svgPoster,
				permalink_url: 'https://3fp.org/tempe-ride-post'
			},
			replies: []
		}
	];

	const pageData = {
		group: socialFixture.group,
		can_manage_social: true,
		is_claimed: true,
		session_user_id: 'owner-1'
	};

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	const waitForTransitions = () =>
		page.evaluate(() =>
			Promise.all(
				document
					.getAnimations()
					.filter((a) => a.effect?.getTiming?.().iterations !== Infinity)
					.map((a) => a.finished.catch(() => {}))
			)
		);
	let socialLoadStatus = 200;
	let commentSyncStatus = 200;

	try {
		await page.route(`**/api/groups/${slug}/social`, async (route) => {
			if (socialLoadStatus !== 200) {
				await route.fulfill({
					status: socialLoadStatus,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Social API unavailable' })
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: socialFixture })
			});
		});

		await page.route(new RegExp(`/api/groups/${slug}/social/posts(?:\\?|$)`), async (route) => {
			if (route.request().method() === 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: postsFixture[0] })
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: postsFixture })
			});
		});

		await page.route(new RegExp(`/api/groups/${slug}/social/library(?:\\?|$)`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [] })
			});
		});

		await page.route(new RegExp(`/api/groups/${slug}/social/comments(?:\\?|$)`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						comments: commentsFixture,
						pagination: { offset: 0, limit: 20, total: 1 }
					}
				})
			});
		});

		await page.route(`**/api/groups/${slug}/social/comments/sync`, async (route) => {
			if (commentSyncStatus !== 200) {
				await route.fulfill({
					status: commentSyncStatus,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Comment sync failed' })
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: { summary: [{ platform: 'facebook', ok: true }] }
				})
			});
		});

		await page.route(`**/api/groups/${slug}/social/ai-caption`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						caption: '3 feet is the law — join our Tuesday community ride!',
						ai_prompt: 'Bold safe-passing cycling advocacy poster'
					}
				})
			});
		});

		await page.route('**/api/ai/generate-image', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					url: svgPoster,
					file_name: 'ai-poster.png',
					mime_type: 'image/png',
					size_bytes: 1024
				})
			});
		});

		// 1. Page-level loadError banner exposes role="alert"
		socialLoadStatus = 500;
		await page.goto(`${sharedHarness.origin}/groups/${slug}/manage/social`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => globalThis.__ROUTE_HARNESS_READY === true);
		await page.evaluate(({ pathname, data }) => globalThis.__mountRoute({ pathname, data }), {
			pathname: `/groups/${slug}/manage/social`,
			data: pageData
		});
		const loadErrorBanner = page.locator('[role="alert"]', {
			hasText: 'Social API unavailable'
		});
		await loadErrorBanner.waitFor({ state: 'visible' });
		assert.equal(
			await loadErrorBanner.getAttribute('role'),
			'alert',
			'Expected role="alert" on page-level loadError banner'
		);

		// 2. Mount normally and verify page-level actionError and actionNotice banners
		socialLoadStatus = 200;
		await page.evaluate(({ pathname, data }) => globalThis.__mountRoute({ pathname, data }), {
			pathname: `/groups/${slug}/manage/social`,
			data: pageData
		});
		await page.locator('button', { hasText: 'Sync & Refresh' }).waitFor({ state: 'visible' });

		commentSyncStatus = 500;
		await page.locator('button', { hasText: 'Sync & Refresh' }).click();
		const pageActionError = page.locator('[role="alert"]', { hasText: 'Comment sync failed' });
		await pageActionError.waitFor({ state: 'visible' });
		assert.equal(
			await pageActionError.getAttribute('role'),
			'alert',
			'Expected role="alert" on page-level actionError banner'
		);

		commentSyncStatus = 200;
		await page.locator('button', { hasText: 'Sync & Refresh' }).click();
		const pageActionNotice = page.locator('[role="status"]', { hasText: 'Comments synced.' });
		await pageActionNotice.waitFor({ state: 'visible' });
		assert.equal(
			await pageActionNotice.getAttribute('role'),
			'status',
			'Expected role="status" on page-level actionNotice banner'
		);
		assert.equal(
			await pageActionNotice.getAttribute('aria-live'),
			'polite',
			'Expected aria-live="polite" on page-level actionNotice banner'
		);

		// 3. Inline comment reply textarea: accessible label, wrapped focus-visible outline in dark/light/forced-colors, and mouse click
		const replyTrigger = page.locator('button.comment-reply-trigger').first();
		await replyTrigger.waitFor({ state: 'visible' });
		await replyTrigger.click();
		await page.locator('.reply-textarea').first().waitFor({ state: 'visible' });

		const replyLabel = await page.evaluate(() => {
			const textarea = document.querySelector('.reply-textarea');
			return textarea instanceof HTMLTextAreaElement ? textarea.getAttribute('aria-label') : null;
		});
		assert.ok(
			replyLabel && replyLabel.includes('East Valley Rider'),
			`Expected programmatic aria-label on .reply-textarea, got ${JSON.stringify(replyLabel)}`
		);

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			await page.locator('#test-focus-anchor').focus();
			await waitForTransitions();
			const unfocusedWrapperBorder = await page.evaluate(() => {
				const el = document.querySelector('.reply-input-wrapper');
				return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
			});

			await tabIntoControl(page, '.reply-textarea');
			await waitForTransitions();
			const metrics = await readWrappedFocusMetrics(
				page,
				'.reply-textarea',
				'.reply-input-wrapper'
			);
			assert.ok(metrics, 'Expected .reply-textarea wrapped focus metrics');
			assert.equal(metrics.isActive, true, 'Expected Tab focus on .reply-textarea');
			assert.equal(metrics.matchesFocusVisible, true, 'Expected :focus-visible on .reply-textarea');
			assert.equal(
				metrics.inputOutlineStyle,
				'none',
				`Expected suppressed inner outline on .reply-textarea (${themeClass || 'light'})`
			);
			assert.equal(
				metrics.wrapperOutlineStyle,
				'solid',
				`Expected solid outline on .reply-input-wrapper (${themeClass || 'light'})`
			);
			assert.equal(
				metrics.wrapperOutlineWidth,
				'2px',
				`Expected 2px outline on .reply-input-wrapper (${themeClass || 'light'})`
			);
			assert.equal(
				metrics.wrapperOutlineOffset,
				'2px',
				`Expected 2px outline-offset on .reply-input-wrapper (${themeClass || 'light'})`
			);
			assert.notEqual(
				metrics.wrapperBorderTopColor,
				unfocusedWrapperBorder,
				`Expected focus-within border shift on .reply-input-wrapper (${themeClass || 'light'})`
			);
			const wrapperContrast = await readOutlineContrastMetrics(page, '.reply-input-wrapper');
			assert.ok(wrapperContrast, 'Expected outline contrast metrics for .reply-input-wrapper');
			assert.ok(
				wrapperContrast.contrastRatio >= 3,
				`Expected >= 3:1 outline contrast on .reply-input-wrapper (${themeClass || 'light'}), got ${wrapperContrast.contrastRatio}:1 (${wrapperContrast.outlineRgb} on ${wrapperContrast.surfaceRgb})`
			);
			assert.equal(
				wrapperContrast.outlineRgb,
				wrapperContrast.primary500Rgb,
				`Expected yellow primary-500 ring on dark .comment-card surface for .reply-input-wrapper (${themeClass || 'light'})`
			);
		}

		await page.emulateMedia({ forcedColors: 'active' });
		await tabIntoControl(page, '.reply-textarea');
		const forcedReplyMetrics = await readWrappedFocusMetrics(
			page,
			'.reply-textarea',
			'.reply-input-wrapper'
		);
		assert.ok(forcedReplyMetrics, 'Expected forced-colors .reply-textarea metrics');
		assert.equal(forcedReplyMetrics.isActive, true);
		assert.equal(
			forcedReplyMetrics.inputOutlineStyle,
			'none',
			'Expected suppressed inner outline on .reply-textarea in forced-colors'
		);
		assert.equal(
			forcedReplyMetrics.wrapperOutlineStyle,
			'solid',
			'Expected solid outline on .reply-input-wrapper in forced-colors'
		);
		assert.equal(
			forcedReplyMetrics.wrapperOutlineWidth,
			'2px',
			'Expected 2px outline on .reply-input-wrapper in forced-colors'
		);
		assert.equal(
			forcedReplyMetrics.wrapperOutlineOffset,
			'2px',
			'Expected 2px outline-offset on .reply-input-wrapper in forced-colors'
		);

		// Mouse click on .reply-textarea shifts wrapper border without double outline
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('#test-focus-anchor').focus();
		await waitForTransitions();
		const unfocusedClickWrapperBorder = await page.evaluate(() => {
			const el = document.querySelector('.reply-input-wrapper');
			return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
		});
		await page.locator('.reply-textarea').first().click();
		await waitForTransitions();
		const clickedReplyMetrics = await readWrappedFocusMetrics(
			page,
			'.reply-textarea',
			'.reply-input-wrapper'
		);
		assert.ok(clickedReplyMetrics, 'Expected clicked .reply-textarea metrics');
		assert.equal(clickedReplyMetrics.isActive, true);
		assert.equal(
			clickedReplyMetrics.inputOutlineStyle,
			'none',
			'Expected no inner outline on mouse click of .reply-textarea'
		);
		assert.notEqual(
			clickedReplyMetrics.wrapperBorderTopColor,
			unfocusedClickWrapperBorder,
			'Expected mouse click to shift border-color on .reply-input-wrapper'
		);

		// 4. Open composer modal and expand Draft with AI disclosure
		await page.locator('button', { hasText: 'Schedule Content' }).click();
		await page.locator('dialog.composer-dialog[open]').waitFor({ state: 'visible' });
		await page.locator('dialog.composer-dialog summary', { hasText: 'Draft with AI' }).click();
		await page.locator('#social-ai-style-select').waitFor({ state: 'visible' });

		// 5. Verify programmatic labels on Schedule Time and AI prompt textarea
		const composerLabels = await page.evaluate(() => {
			const scheduleInput = document.querySelector('#composer-schedule-time');
			const scheduleLabelText =
				scheduleInput instanceof HTMLInputElement && scheduleInput.labels?.length
					? Array.from(scheduleInput.labels)
							.map((l) => (l.textContent || '').trim())
							.join(' ')
					: '';
			const aiTextarea = document.querySelector('.ai-draft-panel__textarea');
			const aiLabelText =
				aiTextarea instanceof HTMLTextAreaElement
					? aiTextarea.getAttribute('aria-label') || ''
					: '';
			return { scheduleLabelText, aiLabelText };
		});
		assert.equal(
			composerLabels.scheduleLabelText,
			'Schedule Time',
			'Expected <label for="composer-schedule-time"> associated with Schedule Time input'
		);
		assert.equal(
			composerLabels.aiLabelText,
			'AI post prompt',
			'Expected programmatic aria-label on AI prompt textarea'
		);

		// 6. Verify toggle button groups (POST_TARGETS, PLATFORMS, SOCIAL_IMAGE_GENERATION_MODELS)
		const verifyToggleGroup = async (groupLabelId, expectedLabel) => {
			const info = await page.evaluate((labelId) => {
				const group = document.querySelector(`[role="group"][aria-labelledby="${labelId}"]`);
				const heading = document.getElementById(labelId);
				if (!(group instanceof HTMLElement) || !(heading instanceof HTMLElement)) return null;
				const buttons = Array.from(group.querySelectorAll('button')).map((btn) => ({
					text: (btn.textContent || '').trim(),
					pressed: btn.getAttribute('aria-pressed')
				}));
				return {
					headingText: (heading.textContent || '').trim(),
					buttons
				};
			}, groupLabelId);
			assert.ok(info, `Expected role="group" with aria-labelledby="${groupLabelId}"`);
			assert.equal(info.headingText, expectedLabel);
			assert.ok(info.buttons.length >= 2, `Expected >= 2 buttons in ${expectedLabel}`);
			for (const btn of info.buttons) {
				assert.ok(
					btn.pressed === 'true' || btn.pressed === 'false',
					`Expected aria-pressed="true"|"false" on ${btn.text} in ${expectedLabel}, got ${btn.pressed}`
				);
			}
			return info.buttons;
		};

		const postTargetButtons = await verifyToggleGroup('composer-post-type-label', 'Post Type');
		assert.equal(
			postTargetButtons.filter((b) => b.pressed === 'true').length,
			1,
			'Expected exactly one active POST_TARGETS button'
		);

		const platformButtons = await verifyToggleGroup('composer-platforms-label', 'Publish To');
		assert.ok(
			platformButtons.some((b) => b.pressed === 'true'),
			'Expected at least one active PLATFORMS button'
		);

		const modelButtons = await verifyToggleGroup('composer-ai-model-label', 'Model');
		assert.equal(
			modelButtons.filter((b) => b.pressed === 'true').length,
			1,
			'Expected exactly one active SOCIAL_IMAGE_GENERATION_MODELS button'
		);

		// Toggle an inactive button in each group and verify aria-pressed updates
		await page
			.locator(
				'[role="group"][aria-labelledby="composer-post-type-label"] button[aria-pressed="false"]'
			)
			.first()
			.click();
		const updatedPostTargets = await verifyToggleGroup('composer-post-type-label', 'Post Type');
		assert.equal(
			updatedPostTargets[0].pressed,
			postTargetButtons[0].pressed === 'true' ? 'false' : 'true',
			'Expected POST_TARGETS aria-pressed to update on click'
		);
		// Switch back to Post so #composer-caption is visible for focus tests
		await page
			.locator(
				'[role="group"][aria-labelledby="composer-post-type-label"] button[aria-pressed="false"]'
			)
			.first()
			.click();

		await page
			.locator('[role="group"][aria-labelledby="composer-platforms-label"] button')
			.first()
			.click();
		const updatedPlatforms = await verifyToggleGroup('composer-platforms-label', 'Publish To');
		assert.equal(
			updatedPlatforms[0].pressed,
			platformButtons[0].pressed === 'true' ? 'false' : 'true',
			'Expected PLATFORMS aria-pressed to toggle on click'
		);
		// Re-enable platform
		await page
			.locator('[role="group"][aria-labelledby="composer-platforms-label"] button')
			.first()
			.click();

		await page
			.locator(
				'[role="group"][aria-labelledby="composer-ai-model-label"] button[aria-pressed="false"]'
			)
			.first()
			.click();
		const updatedModels = await verifyToggleGroup('composer-ai-model-label', 'Model');
		assert.equal(
			updatedModels[0].pressed,
			modelButtons[0].pressed === 'true' ? 'false' : 'true',
			'Expected SOCIAL_IMAGE_GENERATION_MODELS aria-pressed to update on click'
		);

		// 7. Verify composer modal actionError (role="alert") and actionNotice (role="status" aria-live="polite")
		await page.locator('#composer-caption').fill('Test ride post for alert verification');
		await page
			.locator('dialog.composer-dialog .composer-footer button', { hasText: /^Draft$/ })
			.click();
		const modalError = page.locator(
			'dialog.composer-dialog .composer-feedback--error[role="alert"]'
		);
		await modalError.waitFor({ state: 'visible' });
		assert.match(
			(await modalError.textContent()) || '',
			/Instagram posts require at least one uploaded image/
		);

		await page.locator('.ai-draft-panel__textarea').fill('Draft a Tuesday community ride post');
		await page.locator('button.ai-draft-panel__send-btn').click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Replace caption' })
			.click();
		const modalNotice = page.locator(
			'dialog.composer-dialog .composer-feedback--success[role="status"][aria-live="polite"]'
		);
		await modalNotice.waitFor({ state: 'visible' });
		assert.equal(await modalNotice.getAttribute('role'), 'status');
		assert.equal(await modalNotice.getAttribute('aria-live'), 'polite');

		// 8. Verify 2px solid focus-visible outlines on composer controls across dark, light, and forced-colors modes
		const composerSelectors = [
			'#composer-caption',
			'#composer-schedule-time',
			'.ai-draft-panel__textarea',
			'#ai-tone',
			'#social-ai-style-select'
		];

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of composerSelectors) {
				await page.locator('button.composer-close-btn').focus();
				await waitForTransitions();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				await waitForTransitions();
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected focus metrics for ${selector}`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus border-color shift on ${selector} (${themeClass || 'light'})`
				);
				const contrast = await readOutlineContrastMetrics(page, selector);
				assert.ok(contrast, `Expected outline contrast metrics for ${selector}`);
				assert.ok(
					contrast.contrastRatio >= 3,
					`Expected >= 3:1 outline contrast on ${selector} (${themeClass || 'light'}), got ${contrast.contrastRatio}:1 (${contrast.outlineRgb} on ${contrast.surfaceRgb})`
				);
				assert.equal(
					contrast.outlineRgb,
					contrast.primary500Rgb,
					`Expected yellow primary-500 ring on dark composer surface for ${selector} (${themeClass || 'light'})`
				);
			}
		}

		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of composerSelectors) {
			await tabIntoControl(page, selector);
			await waitForTransitions();
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors focus metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}

		// 9. Verify ArtworkStyleFields compact select on real light (surface-50) and dark (surface-950) page surfaces
		await page.emulateMedia({ forcedColors: 'none' });
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/artwork-style-fields',
				componentProps: {
					compact: true,
					idPrefix: 'light-surface-artwork'
				}
			});
		});
		const compactSelectSelector = '#light-surface-artwork-select';
		await page.locator(compactSelectSelector).waitFor({ state: 'visible' });

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });
			await page.locator('#test-focus-anchor').focus();
			await tabIntoControl(page, compactSelectSelector);
			await waitForTransitions();

			const metrics = await readFocusMetrics(page, compactSelectSelector, false);
			assert.ok(metrics, `Expected focus metrics for standalone ${compactSelectSelector}`);
			assert.equal(metrics.isActive, true);
			assert.equal(metrics.matchesFocusVisible, true);
			assert.equal(metrics.outlineStyle, 'solid');
			assert.equal(metrics.outlineWidth, '2px');
			assert.equal(metrics.outlineOffset, '2px');

			const contrast = await readOutlineContrastMetrics(page, compactSelectSelector);
			assert.ok(contrast, `Expected contrast metrics for standalone ${compactSelectSelector}`);
			assert.ok(
				contrast.contrastRatio >= 3,
				`Expected >= 3:1 outline contrast on standalone ArtworkStyleFields (${themeClass || 'light'}), got ${contrast.contrastRatio}:1 (${contrast.outlineRgb} on ${contrast.surfaceRgb})`
			);
			const expectedRgb = themeClass === 'dark' ? contrast.primary500Rgb : contrast.surface950Rgb;
			assert.equal(
				contrast.outlineRgb,
				expectedRgb,
				`Expected ${themeClass === 'dark' ? 'primary-500 yellow' : 'surface-950 dark'} outline on standalone ArtworkStyleFields (${themeClass || 'light'})`
			);
		}

		await page.emulateMedia({ forcedColors: 'active' });
		await page.locator('#test-focus-anchor').focus();
		await tabIntoControl(page, compactSelectSelector);
		await waitForTransitions();
		const forcedCompactMetrics = await readFocusMetrics(page, compactSelectSelector, false);
		assert.ok(
			forcedCompactMetrics,
			'Expected forced-colors metrics for standalone ArtworkStyleFields'
		);
		assert.equal(forcedCompactMetrics.isActive, true);
		assert.equal(forcedCompactMetrics.matchesFocusVisible, true);
		assert.equal(forcedCompactMetrics.outlineStyle, 'solid');
		assert.equal(forcedCompactMetrics.outlineWidth, '2px');
		assert.equal(forcedCompactMetrics.outlineOffset, '2px');
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

const GROUP_MANAGE_PRESENCE_FIXTURE_DATA = {
	group: {
		id: 'group-tbag-1',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safer streets in Tempe.',
		description: 'Community bike advocacy and weekly social rides.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		zip_code: '85281',
		website_url: 'https://tbag.org',
		social_links: {},
		is_published: true
	},
	siteDomains: [],
	siteDomainOrders: [],
	domainReturn: null,
	customDomainIngressEnabled: false,
	group_types: [{ id: 1, name: 'Advocacy' }],
	audience_focuses: [{ id: 1, name: 'All Riders' }],
	riding_disciplines: [{ id: 1, name: 'Road' }],
	skill_levels: [{ id: 1, name: 'All Levels' }],
	selected: {
		group_type_ids: [1],
		audience_focus_ids: [1],
		riding_discipline_ids: [1],
		skill_level_ids: [1]
	},
	owners: [{ user_id: 'admin-1', email: 'organizer@tbag.org' }],
	pendingOwnerInvites: [],
	ownerInviteTtlMinutes: 60,
	donation_account: null,
	membership_billing_guard: null,
	stripe_status: '',
	stripe_reason: '',
	current_user_id: 'admin-1',
	current_profile: { user_id: 'admin-1', email: 'organizer@tbag.org', admin: true },
	micrositeSlug: 'tempe-bicycle-action-group',
	availableGroups: [
		{
			id: 'group-tbag-1',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ'
		},
		{
			id: 'group-phx-2',
			slug: 'phoenix-spokes',
			name: 'Phoenix Spokes People',
			city: 'Phoenix',
			state_region: 'AZ'
		}
	],
	groupTypeNames: ['Advocacy'],
	recommendedSiteTemplateId: 'advocacy',
	defaultSiteConfig: {
		site_title: 'Tempe Bicycle Action Group',
		site_tagline: 'Advocating for safer streets in Tempe.',
		ride_widget_title: 'Upcoming rides',
		ride_widget_host_scope: 'selected_groups',
		ride_widget_group_ids: ['group-tbag-1'],
		faq_items: [
			{
				question: 'Do I need to be an experienced rider?',
				answer: 'No — new riders are welcome on every social ride.'
			}
		],
		sponsor_items: [],
		site_pages: [
			{
				id: 'home',
				slug: '',
				title: 'Home',
				description: 'Welcome home',
				is_home: true,
				blocks: [
					{ id: 'site-hero', type: 'hero', title: 'Tempe Bicycle Action Group' },
					{ id: 'site-story', type: 'story', eyebrow: 'About', title: 'Who we are' },
					{ id: 'site-ride-calendar', type: 'ride_calendar', title: 'Upcoming rides' }
				]
			},
			{
				id: 'page-about',
				slug: 'about',
				title: 'About Us',
				description: 'Learn about our advocacy work.',
				is_home: false,
				blocks: [
					{ id: 'site-hero', type: 'hero', title: 'About Us' },
					{
						id: 'site-text-1',
						type: 'text',
						eyebrow: 'Mission',
						title: 'Our mission',
						body: 'Safer streets for everyone.'
					}
				]
			}
		]
	},
	siteConfig: {
		site_title: 'Tempe Bicycle Action Group',
		site_tagline: 'Advocating for safer streets in Tempe.',
		ride_widget_title: 'Upcoming rides',
		ride_widget_host_scope: 'selected_groups',
		ride_widget_group_ids: ['group-tbag-1'],
		faq_items: [
			{
				question: 'Do I need to be an experienced rider?',
				answer: 'No — new riders are welcome on every social ride.'
			}
		],
		sponsor_items: [],
		site_pages: [
			{
				id: 'home',
				slug: '',
				title: 'Home',
				description: 'Welcome home',
				is_home: true,
				blocks: [
					{ id: 'site-hero', type: 'hero', title: 'Tempe Bicycle Action Group' },
					{ id: 'site-story', type: 'story', eyebrow: 'About', title: 'Who we are' },
					{ id: 'site-ride-calendar', type: 'ride_calendar', title: 'Upcoming rides' }
				]
			},
			{
				id: 'page-about',
				slug: 'about',
				title: 'About Us',
				description: 'Learn about our advocacy work.',
				is_home: false,
				blocks: [
					{ id: 'site-hero', type: 'hero', title: 'About Us' },
					{
						id: 'site-text-1',
						type: 'text',
						eyebrow: 'Mission',
						title: 'Our mission',
						body: 'Safer streets for everyone.'
					}
				]
			}
		]
	},
	previewPath: '/tempe-bicycle-action-group',
	directoryPreviewPath: '/groups/tempe-bicycle-action-group',
	liveUrl: 'https://3fp.org/tempe-bicycle-action-group',
	directoryUrl: 'https://3fp.org/groups/tempe-bicycle-action-group',
	initialView: 'profile',
	saved: '',
	republished: '',
	generated: '',
	reset: ''
};

const GROUP_SITE_BLOCK_EDITOR_FIXTURE_PROPS = {
	blocks: [
		{ id: 'site-hero', type: 'hero', title: 'Tempe Bicycle Action Group' },
		{
			id: 'site-story',
			type: 'story',
			eyebrow: 'About us',
			title: 'Who we are'
		},
		{
			id: 'site-text-1',
			type: 'text',
			eyebrow: 'Community',
			title: 'Weekly Rides',
			body: 'Join us every Saturday morning.'
		}
	],
	config: {
		site_title: 'Tempe Bicycle Action Group',
		site_tagline: 'Advocating for safer streets in Tempe.',
		hero_style: 'immersive',
		ride_widget_title: 'Upcoming rides',
		sponsor_items: []
	},
	group: {
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safer streets in Tempe.',
		description: 'Community bike advocacy and weekly social rides.',
		city: 'Tempe',
		state_region: 'AZ'
	},
	page: {
		id: 'home',
		slug: '',
		title: 'Home',
		description: 'Welcome home',
		is_home: true
	}
};

test('/groups/[slug]/manage/presence restores page address focus outlines, labels FAQ and ride-widget inputs, and announces enrichment live regions', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/presence',
					data
				});
			},
			{ data: GROUP_MANAGE_PRESENCE_FIXTURE_DATA }
		);

		// 1. Admin Deep Enrich live regions (error alert + success polite status)
		let enrichResponseMode = 'error';
		await page.route('**/api/ai/enrich-group', async (route) => {
			if (enrichResponseMode === 'error') {
				await route.fulfill({
					status: 500,
					contentType: 'text/plain',
					body: 'Enrichment service temporarily unavailable.'
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					fields: { tagline: 'Updated tagline from deep enrich.' },
					categories: {}
				})
			});
		});

		const enrichButton = page.getByRole('button', { name: /Deep Enrich Profile \(Admin\)/i });
		await enrichButton.click();
		const errorAlert = page.locator('p[role="alert"]', {
			hasText: 'Enrichment service temporarily unavailable.'
		});
		await errorAlert.waitFor({ state: 'visible' });
		assert.equal(await errorAlert.getAttribute('role'), 'alert');

		enrichResponseMode = 'success';
		await enrichButton.click();
		const successStatus = page.locator('p[role="status"][aria-live="polite"]', {
			hasText: 'AI profile enrichment staged.'
		});
		await successStatus.waitFor({ state: 'visible' });
		assert.equal(await successStatus.getAttribute('role'), 'status');
		assert.equal(await successStatus.getAttribute('aria-live'), 'polite');

		// 2. Page address wrapper shows 2px solid outline in dark, light, and forced-colors modes
		await page.locator('#presence-view-builder').click();
		await page.getByRole('tab', { name: /About Us/i }).click();
		const pageAddressWrapper = '.page-address-field';
		const pageAddressInput = '.page-address-field input';
		await page.locator(pageAddressInput).waitFor({ state: 'visible' });

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });
			await page.locator('#test-focus-anchor').focus();

			await tabIntoControl(page, pageAddressInput);
			const metrics = await readWrappedFocusMetrics(page, pageAddressInput, pageAddressWrapper);
			const contrast = await readOutlineContrastMetrics(page, pageAddressWrapper);
			assert.ok(
				contrast && contrast.contrastRatio >= 3,
				`Expected at least 3:1 page address focus contrast (${themeClass || 'light'}), got ${contrast?.contrastRatio}`
			);
			assert.ok(metrics, `Expected page address metrics (${themeClass || 'light'})`);
			assert.equal(metrics.isActive, true, 'Expected Tab focus on page address input');
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				'Expected :focus-visible on page address input'
			);
			assert.equal(
				metrics.inputOutlineStyle,
				'none',
				`Expected no double outline on inner page address input (${themeClass || 'light'})`
			);
			assert.equal(
				metrics.wrapperOutlineStyle,
				'solid',
				`Expected solid outline on page address wrapper (${themeClass || 'light'})`
			);
			assert.equal(
				metrics.wrapperOutlineWidth,
				'2px',
				`Expected 2px outline on page address wrapper (${themeClass || 'light'})`
			);
		}

		await page.emulateMedia({ forcedColors: 'active' });
		await tabIntoControl(page, pageAddressInput);
		const forcedAddressMetrics = await readWrappedFocusMetrics(
			page,
			pageAddressInput,
			pageAddressWrapper
		);
		assert.ok(forcedAddressMetrics, 'Expected forced-colors page address metrics');
		assert.equal(forcedAddressMetrics.isActive, true);
		assert.equal(forcedAddressMetrics.wrapperOutlineStyle, 'solid');
		assert.equal(forcedAddressMetrics.wrapperOutlineWidth, '2px');
		await page.emulateMedia({ forcedColors: 'none' });

		// 3. FAQ question input and answer textarea expose programmatic accessible names
		await page.locator('#presence-view-quick').click();
		await page.getByRole('button', { name: /Add question/i }).click();
		const faqQuestionInput = page.getByLabel('FAQ question 1');
		const faqAnswerTextarea = page.getByLabel('FAQ answer 1');
		await faqQuestionInput.waitFor({ state: 'visible' });
		await faqAnswerTextarea.waitFor({ state: 'visible' });
		assert.equal(await faqQuestionInput.getAttribute('aria-label'), 'FAQ question 1');
		assert.equal(await faqAnswerTextarea.getAttribute('aria-label'), 'FAQ answer 1');

		// 4. Ride-widget group search input exposes a programmatic accessible name
		await page.locator('#presence-view-rides').click();
		const rideGroupSearch = page.getByRole('searchbox', {
			name: 'Search groups for ride calendar'
		});
		await rideGroupSearch.waitFor({ state: 'visible' });
		assert.equal(
			await rideGroupSearch.getAttribute('aria-label'),
			'Search groups for ride calendar'
		);
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('GroupSiteBlockEditor preserves section button focus outlines, renders desktop aside landmark, and traps/restores focus in native mobile dialogs', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-site-block-editor',
					data: {},
					componentProps
				});
			},
			{ componentProps: GROUP_SITE_BLOCK_EDITOR_FIXTURE_PROPS }
		);

		// 1. Desktop (>= 96rem): section settings is an <aside> landmark with no role="dialog"
		const desktopAsideCheck = await page.evaluate(() => {
			const aside = document.querySelector('aside[aria-label="Section settings"]');
			const anyDialogWithSettings = Array.from(document.querySelectorAll('[role="dialog"]')).filter(
				(el) => el.getAttribute('aria-label') === 'Section settings'
			);
			return {
				hasAside: aside instanceof HTMLElement,
				asideRole: aside?.getAttribute('role') ?? null,
				asideVisible:
					aside instanceof HTMLElement ? getComputedStyle(aside).display !== 'none' : false,
				divDialogCount: anyDialogWithSettings.length
			};
		});
		assert.deepEqual(desktopAsideCheck, {
			hasAside: true,
			asideRole: null,
			asideVisible: true,
			divDialogCount: 0
		});

		// Clicking a section on desktop selects it without opening any <dialog>
		const storySectionBtnSelector = '[data-editor-block-id="site-story"] > button';
		await page.locator(storySectionBtnSelector).click();
		const openDialogsOnDesktop = await page.evaluate(
			() => document.querySelectorAll('dialog[open]').length
		);
		assert.equal(openDialogsOnDesktop, 0, 'Expected no modal dialog to open on 2xl desktop');

		// 2. Section overlay buttons show 2px solid outline in dark, light, and forced-colors modes
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });
			await page.locator('#test-focus-anchor').focus();
			await tabIntoControl(page, storySectionBtnSelector);
			const metrics = await readFocusMetrics(page, storySectionBtnSelector, false);
			assert.ok(metrics, `Expected section button metrics (${themeClass || 'light'})`);
			assert.equal(metrics.isActive, true);
			assert.equal(metrics.matchesFocusVisible, true);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline on section button (${themeClass || 'light'})`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline on section button (${themeClass || 'light'})`
			);
		}

		await page.emulateMedia({ forcedColors: 'active' });
		await tabIntoControl(page, storySectionBtnSelector);
		const forcedSectionMetrics = await readFocusMetrics(page, storySectionBtnSelector, false);
		assert.ok(forcedSectionMetrics, 'Expected forced-colors section button metrics');
		assert.equal(forcedSectionMetrics.isActive, true);
		assert.equal(forcedSectionMetrics.outlineStyle, 'solid');
		assert.equal(forcedSectionMetrics.outlineWidth, '2px');
		await page.emulateMedia({ forcedColors: 'none' });

		// 3. Narrow viewport (390x844): mobile section library native <dialog>
		await page.setViewportSize({ width: 390, height: 844 });
		const addSectionButton = page.locator('button[aria-controls="site-section-library"]').first();
		await addSectionButton.focus();
		await addSectionButton.click();
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-library');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});

		const paletteOpenState = await page.evaluate(() => {
			const dialog = document.getElementById('site-section-library');
			return {
				isNativeDialog: dialog instanceof HTMLDialogElement,
				isOpen: dialog instanceof HTMLDialogElement ? dialog.open : false,
				isModal: dialog instanceof HTMLDialogElement ? dialog.matches(':modal') : false,
				activeInsideDialog:
					dialog instanceof HTMLElement && dialog.contains(document.activeElement),
				activeAriaLabel: document.activeElement?.getAttribute('aria-label') ?? null,
				scrollLocked: document.documentElement.style.overflow === 'hidden'
			};
		});
		assert.deepEqual(paletteOpenState, {
			isNativeDialog: true,
			isOpen: true,
			isModal: true,
			activeInsideDialog: true,
			activeAriaLabel: 'Close section library',
			scrollLocked: true
		});

		// Pressing Tab keeps focus inside the native modal <dialog>
		await page.keyboard.press('Tab');
		const paletteTabInside = await page.evaluate(() => {
			const dialog = document.getElementById('site-section-library');
			return dialog instanceof HTMLElement && dialog.contains(document.activeElement);
		});
		assert.equal(
			paletteTabInside,
			true,
			'Expected Tab to remain trapped inside section library dialog'
		);

		// Pressing Escape closes the dialog, releases scroll lock, and restores focus to opener
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-library');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const paletteAfterEscape = await page.evaluate(() => {
			const opener = document.querySelector('button[aria-controls="site-section-library"]');
			return {
				restoredToOpener: document.activeElement === opener,
				scrollUnlocked: document.documentElement.style.overflow === ''
			};
		});
		assert.deepEqual(paletteAfterEscape, {
			restoredToOpener: true,
			scrollUnlocked: true
		});

		// Backdrop click closes section library and restores focus
		await addSectionButton.click();
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-library');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		await page.mouse.click(10, 10);
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-library');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const paletteAfterBackdrop = await page.evaluate(() => {
			const opener = document.querySelector('button[aria-controls="site-section-library"]');
			return {
				restoredToOpener: document.activeElement === opener,
				scrollUnlocked: document.documentElement.style.overflow === ''
			};
		});
		assert.deepEqual(paletteAfterBackdrop, {
			restoredToOpener: true,
			scrollUnlocked: true
		});

		// 4. Narrow viewport: mobile section settings native <dialog>
		const sectionTrigger = page.locator(storySectionBtnSelector);
		await sectionTrigger.click();
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-settings');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		const inspectorOpenState = await page.evaluate(() => {
			const dialog = document.getElementById('site-section-settings');
			return {
				isNativeDialog: dialog instanceof HTMLDialogElement,
				isOpen: dialog instanceof HTMLDialogElement ? dialog.open : false,
				isModal: dialog instanceof HTMLDialogElement ? dialog.matches(':modal') : false,
				activeInsideDialog:
					dialog instanceof HTMLElement && dialog.contains(document.activeElement),
				activeTag: document.activeElement?.tagName ?? null,
				activeText: document.activeElement?.textContent?.trim() ?? '',
				scrollLocked: document.documentElement.style.overflow === 'hidden'
			};
		});
		assert.deepEqual(inspectorOpenState, {
			isNativeDialog: true,
			isOpen: true,
			isModal: true,
			activeInsideDialog: true,
			activeTag: 'BUTTON',
			activeText: 'Done',
			scrollLocked: true
		});

		// Escape closes section settings, unlocks scroll, and restores focus to the section button
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-settings');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const inspectorAfterEscape = await page.evaluate((sel) => {
			const opener = document.querySelector(sel);
			return {
				restoredToOpener: document.activeElement === opener,
				scrollUnlocked: document.documentElement.style.overflow === ''
			};
		}, storySectionBtnSelector);
		assert.deepEqual(inspectorAfterEscape, {
			restoredToOpener: true,
			scrollUnlocked: true
		});

		// 5. Resizing across the 2xl (96rem) breakpoint closes any open mobile dialog and releases scroll lock
		await sectionTrigger.click();
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-settings');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		await page.setViewportSize({ width: 1600, height: 900 });
		await page.waitForFunction(() => {
			const dialog = document.getElementById('site-section-settings');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const afterResizeTo2xl = await page.evaluate(() => ({
			openDialogs: document.querySelectorAll('dialog[open]').length,
			scrollUnlocked: document.documentElement.style.overflow === ''
		}));
		assert.deepEqual(afterResizeTo2xl, {
			openDialogs: 0,
			scrollUnlocked: true
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/groups/[slug]/manage/email renders 2px solid focus-visible outlines with 3:1 contrast on subject input wrapper and audience pill labels in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.addStyleTag({ content: '* { transition: none !important; }' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/groups/tempe-bicycle-action-group/manage/email',
				data: {
					group: {
						id: 'group-tbag',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						city: 'Tempe',
						state_region: 'AZ',
						tagline: 'Safer streets and better bicycling.',
						website_url: 'https://tbag.example.org'
					},
					canManageSiteDomains: true,
					defaultActionUrl: 'https://3fp.org/groups/tempe-bicycle-action-group',
					senderDomains: [
						{
							id: 'sender-1',
							from_name: 'Tempe Bicycle Action Group',
							from_email_address: 'rides@tbag.example.org',
							formatted_from_address: 'Tempe Bicycle Action Group <rides@tbag.example.org>',
							ses_verified_for_sending: true,
							verification_status: 'verified',
							dns_records: []
						}
					],
					campaigns: [],
					audienceSummary: {
						active: 42,
						past_due: 3,
						cancelled: 5,
						newsletter: 18,
						total: 68
					},
					siteDomains: [],
					welcomeFailures: [],
					initialView: 'compose'
				}
			});
		});

		await page.locator('#email-subject-input').waitFor({ state: 'visible' });
		await page.locator('button[aria-controls="email-setup-panel-audience"]').click();
		await page.locator('#email-setup-panel-audience').waitFor({ state: 'visible' });

		const wrappedControls = [
			{
				label: 'subject line wrapper',
				inputSelector: '#email-subject-input',
				wrapperSelector: '.email-subject-field',
				expectInnerOutlineNone: true
			},
			{
				label: 'selected audience status pill',
				inputSelector: '#email-audience-first-option',
				wrapperSelector:
					'#email-setup-panel-audience label.email-audience-pill:has(#email-audience-first-option)',
				expectInnerOutlineNone: false
			},
			{
				label: 'newsletter subscribers pill',
				inputSelector:
					'#email-setup-panel-audience label.email-audience-pill:last-of-type input[type="checkbox"]',
				wrapperSelector: '#email-setup-panel-audience label.email-audience-pill:last-of-type',
				expectInnerOutlineNone: false
			}
		];

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const control of wrappedControls) {
				await page.locator('#test-focus-anchor').focus();
				await tabIntoControl(page, control.inputSelector);
				const metrics = await readWrappedFocusMetrics(
					page,
					control.inputSelector,
					control.wrapperSelector
				);
				const contrast = await readOutlineContrastMetrics(page, control.wrapperSelector);
				assert.ok(
					contrast && contrast.contrastRatio >= 3,
					`Expected at least 3:1 focus contrast on ${control.label} (${themeClass || 'light'}), got ${contrast?.contrastRatio}`
				);
				assert.ok(metrics, `Expected wrapped focus metrics for ${control.label}`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${control.label}`);
				assert.equal(
					metrics.matchesFocusVisible,
					true,
					`Expected :focus-visible on ${control.label}`
				);
				if (control.expectInnerOutlineNone) {
					assert.equal(
						metrics.inputOutlineStyle,
						'none',
						`Expected no double outline on inner input for ${control.label} (${themeClass || 'light'})`
					);
				}
				assert.equal(
					metrics.wrapperOutlineStyle,
					'solid',
					`Expected solid outline on ${control.label} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.wrapperOutlineWidth,
					'2px',
					`Expected 2px outline on ${control.label} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.wrapperOutlineOffset,
					'2px',
					`Expected 2px outline offset on ${control.label} (${themeClass || 'light'})`
				);
			}
		}

		await page.emulateMedia({ forcedColors: 'active' });
		for (const control of wrappedControls) {
			await page.locator('#test-focus-anchor').focus();
			await tabIntoControl(page, control.inputSelector);
			const forcedMetrics = await readWrappedFocusMetrics(
				page,
				control.inputSelector,
				control.wrapperSelector
			);
			assert.ok(forcedMetrics, `Expected forced-colors metrics for ${control.label}`);
			assert.equal(forcedMetrics.isActive, true);
			assert.equal(forcedMetrics.wrapperOutlineStyle, 'solid');
			assert.equal(forcedMetrics.wrapperOutlineWidth, '2px');
		}
		await page.emulateMedia({ forcedColors: 'none' });
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('CommunicationsStep status pills and Toggle switch keep 2px solid focus outlines across modes and wire disclosure and live-region ARIA', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const baseProps = {
			showImmediateEmailOption: true,
			showScheduledEmailsSection: true,
			showCustomQuestionsSection: false,
			showSentHistory: true,
			showAiComposer: true,
			volunteerCounts: {
				total: 5,
				approved: 5,
				pending: 0,
				waitlisted: 0,
				checkedIn: 0,
				declined: 0
			},
			eventDetails: { title: 'Spring Bike Valet', timezone: 'America/Phoenix' },
			eventEmails: [
				{
					id: 'sched:1/a',
					emailType: 'reminder',
					subject: 'Reminder',
					body: 'See you soon',
					sendOffsetMinutes: 1440,
					requireConfirmation: false,
					aiComposerOpen: false
				},
				{
					id: 'sent:2026-06-01/update',
					emailType: 'immediate',
					subject: 'Check-in update',
					body: 'Meet at the tent.',
					lastSentAt: '2026-06-01T15:00:00.000Z'
				}
			]
		};

		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/communications-step',
					data: {},
					componentProps
				});
			},
			{ componentProps: baseProps }
		);

		// 1. Focus outlines on Target Statuses pill <label> and <Toggle> track <span> in dark, light, and forced-colors modes
		await page.addStyleTag({
			content: '*, *::before, *::after { transition: none !important; }'
		});
		const focusChecks = [
			{
				label: 'Target Statuses approved pill',
				inputSelector: 'fieldset input[type="checkbox"][value="approved"]',
				targetKind: 'label'
			},
			{
				label: 'Toggle switch track',
				inputSelector: 'input[role="switch"][name="email-confirm-toggle-sched:1/a"]',
				targetKind: 'track'
			}
		];

		for (const check of focusChecks) {
			for (const mode of [
				{
					name: 'dark',
					themeClass: 'dark',
					forcedColors: /** @type {'none' | 'active'} */ ('none')
				},
				{ name: 'light', themeClass: '', forcedColors: /** @type {'none' | 'active'} */ ('none') },
				{
					name: 'forced-colors',
					themeClass: 'dark',
					forcedColors: /** @type {'none' | 'active'} */ ('active')
				}
			]) {
				await page.evaluate((cls) => {
					document.documentElement.className = cls;
				}, mode.themeClass);
				await page.emulateMedia({ forcedColors: mode.forcedColors });
				await tabIntoControl(page, check.inputSelector);

				const metrics = await page.evaluate(
					({ inputSelector, targetKind }) => {
						const input = document.querySelector(inputSelector);
						if (!(input instanceof HTMLInputElement)) return null;
						const visualTarget =
							targetKind === 'label'
								? input.closest('label')
								: (input.parentElement?.querySelector('span[aria-hidden="true"]') ?? null);
						if (!(visualTarget instanceof HTMLElement)) return null;
						const style = getComputedStyle(visualTarget);
						/** @param {string} value */
						const resolveOutlineColor = (value) => {
							const probe = document.createElement('span');
							probe.style.outlineColor = value;
							document.body.appendChild(probe);
							const resolved = getComputedStyle(probe).outlineColor;
							probe.remove();
							return resolved;
						};
						return {
							isActive: document.activeElement === input,
							matchesFocusVisible: input.matches(':focus-visible'),
							outlineStyle: style.outlineStyle,
							outlineWidth: style.outlineWidth,
							outlineOffset: style.outlineOffset,
							outlineColor: style.outlineColor,
							primary500: resolveOutlineColor('var(--color-primary-500)'),
							surface950: resolveOutlineColor('var(--color-surface-950)')
						};
					},
					{ inputSelector: check.inputSelector, targetKind: check.targetKind }
				);

				assert.ok(metrics, `Expected focus metrics for ${check.label} (${mode.name})`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${check.label} (${mode.name})`);
				assert.equal(
					metrics.matchesFocusVisible,
					true,
					`Expected :focus-visible on ${check.label} (${mode.name})`
				);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${check.label} (${mode.name})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${check.label} (${mode.name})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${check.label} (${mode.name})`
				);
				if (mode.name === 'light') {
					assert.equal(
						metrics.outlineColor,
						metrics.surface950,
						`Expected high-contrast surface-950 outline in light mode on ${check.label}`
					);
				} else if (mode.name === 'dark') {
					assert.equal(
						metrics.outlineColor,
						metrics.primary500,
						`Expected high-contrast primary-500 outline in dark mode on ${check.label}`
					);
				}
			}
		}

		await page.emulateMedia({ forcedColors: 'none' });

		// 2. Immediate AI composer disclosure ARIA toggling
		const immediateAiToggle = page.getByRole('button', { name: /Compose with AI/i }).first();
		assert.equal(await immediateAiToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await immediateAiToggle.getAttribute('aria-controls'), null);
		await immediateAiToggle.click();
		const closeImmediateAiToggle = page.getByRole('button', { name: /Close composer/i }).first();
		assert.equal(await closeImmediateAiToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await closeImmediateAiToggle.getAttribute('aria-controls'),
			'ai-composer-drawer-immediate'
		);
		assert.equal(await page.locator('#ai-composer-drawer-immediate').count(), 1);
		await closeImmediateAiToggle.click();
		assert.equal(await immediateAiToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await immediateAiToggle.getAttribute('aria-controls'), null);
		await page.locator('#ai-composer-drawer-immediate').waitFor({ state: 'detached' });

		// 3. Sent History disclosure ARIA toggling with sanitized panel ID
		const sentHistoryToggle = page.getByRole('button', { name: /Check-in update/i }).first();
		assert.equal(await sentHistoryToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await sentHistoryToggle.getAttribute('aria-controls'), null);
		await sentHistoryToggle.click();
		assert.equal(await sentHistoryToggle.getAttribute('aria-expanded'), 'true');
		const sentPanelId = await sentHistoryToggle.getAttribute('aria-controls');
		assert.equal(sentPanelId, 'sent-email-history-panel-sent-2026-06-01-update');
		assert.equal(await page.locator(`#${sentPanelId}`).count(), 1);
		await sentHistoryToggle.click();
		assert.equal(await sentHistoryToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await sentHistoryToggle.getAttribute('aria-controls'), null);
		await page.locator(`#${sentPanelId}`).waitFor({ state: 'detached' });

		// 4. Zero-recipient warning renders as a polite status live region only when count is 0
		const zeroWarningLocator = page.locator(
			'[role="status"][aria-live="polite"]:has-text("No volunteers match the selected statuses.")'
		);
		assert.equal(await zeroWarningLocator.count(), 0);
		await page.locator('fieldset label', { hasText: /Approved \(5\)/ }).click();
		assert.equal(await zeroWarningLocator.count(), 1);
		await page.locator('fieldset label', { hasText: /Approved \(5\)/ }).click();
		assert.equal(await zeroWarningLocator.count(), 0);

		// 5. Scheduled AI composer disclosure with sanitized panel ID when expanded
		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/communications-step',
					data: {},
					componentProps: {
						...componentProps,
						eventEmails: componentProps.eventEmails.map((email) =>
							email.id === 'sched:1/a' ? { ...email, aiComposerOpen: true } : email
						)
					}
				});
			},
			{ componentProps: baseProps }
		);
		const scheduledAiToggle = page.getByRole('button', { name: /Close composer/i }).first();
		assert.equal(await scheduledAiToggle.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await scheduledAiToggle.getAttribute('aria-controls'),
			'ai-composer-drawer-scheduled-sched-1-a'
		);
		assert.equal(await page.locator('#ai-composer-drawer-scheduled-sched-1-a').count(), 1);
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

const ADMIN_GROUPS_OUTREACH_FIXTURE_DATA = {
	q: '',
	contact: 'all',
	minCompleteness: 0,
	sort: 'priority',
	groups: [
		{
			id: 'group-alpha',
			name: 'Tempe Spoke Club',
			slug: 'tempe-spoke-club',
			city: 'Tempe',
			state_region: 'AZ',
			logo_url: '',
			cover_photo_url: '',
			public_contact_email: 'hello@tempespoke.example',
			social_links: { instagram: 'https://instagram.com/tempespoke' },
			completeness: 84,
			priority_score: 92,
			contacts_count: 2,
			is_low_priority: false,
			claim_url: 'https://3fp.org/groups/tempe-spoke-club/claim',
			enrichment: null,
			last_contact: null
		},
		{
			id: 'group-beta',
			name: 'Mesa Rollers',
			slug: 'mesa-rollers',
			city: 'Mesa',
			state_region: 'AZ',
			logo_url: '',
			cover_photo_url: '',
			public_contact_email: 'ride@mesarollers.example',
			social_links: {},
			completeness: 65,
			priority_score: 74,
			contacts_count: 1,
			is_low_priority: false,
			claim_url: 'https://3fp.org/groups/mesa-rollers/claim',
			enrichment: null,
			last_contact: null
		}
	]
};

test('/admin/groups/outreach uses native modal mobile sheet, role="alert" on email errors, and ConfirmDialog for deletion', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = async ({ action, formData }) => {
					const groupId = String(formData.get('group_id') || '');
					if (action === '?/generate') {
						return {
							type: 'success',
							data: {
								selectedGroupId: groupId,
								generatedSubject: `Hello ${groupId}`,
								generatedMessage: `Draft outreach for ${groupId}`
							}
						};
					}
					if (action === '?/sendMessage') {
						return {
							type: 'failure',
							data: {
								selectedGroupId: groupId,
								error: 'SMTP delivery failed.'
							}
						};
					}
					if (action === '?/deleteGroup') {
						return {
							type: 'success',
							data: { deletedGroupId: groupId }
						};
					}
					return { type: 'success', data: {} };
				};
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/admin/groups/outreach',
					data
				});
			},
			{ data: ADMIN_GROUPS_OUTREACH_FIXTURE_DATA }
		);

		// 1. Selecting a group below lg opens native <dialog aria-label="Outreach details"> as modal,
		//    locks root scroll, focuses Back, and renders detail form IDs once.
		const alphaButton = page.locator('button[data-outreach-group-id="group-alpha"]');
		await alphaButton.focus();
		await alphaButton.click();

		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});

		const openSheetState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			const activeText = document.activeElement?.textContent?.trim() || '';
			return {
				isNativeDialog: dialog instanceof HTMLDialogElement,
				isModal: dialog instanceof HTMLDialogElement ? dialog.matches(':modal') : false,
				activeInsideDialog:
					dialog instanceof HTMLElement && dialog.contains(document.activeElement),
				activeIsBackButton:
					document.activeElement instanceof HTMLButtonElement && activeText === 'Back',
				scrollLocked: document.documentElement.style.overflow === 'hidden',
				subjectInputCount: document.querySelectorAll('#subject-group-alpha').length
			};
		});
		assert.deepEqual(openSheetState, {
			isNativeDialog: true,
			isModal: true,
			activeInsideDialog: true,
			activeIsBackButton: true,
			scrollLocked: true,
			subjectInputCount: 1
		});

		// 2. Escape closes the mobile sheet, unlocks root scroll, and restores focus to triggering button
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const afterEscapeState = await page.evaluate(() => {
			const trigger = document.querySelector('button[data-outreach-group-id="group-alpha"]');
			return {
				restoredToTrigger: document.activeElement === trigger,
				scrollUnlocked: document.documentElement.style.overflow === ''
			};
		});
		assert.deepEqual(afterEscapeState, {
			restoredToTrigger: true,
			scrollUnlocked: true
		});

		// 3. Re-opening and clicking Back closes the mobile sheet and restores focus to triggering button
		await alphaButton.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		const backButton = page.locator('dialog[aria-label="Outreach details"] button', {
			hasText: 'Back'
		});
		await backButton.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const afterBackState = await page.evaluate(() => {
			const trigger = document.querySelector('button[data-outreach-group-id="group-alpha"]');
			return {
				restoredToTrigger: document.activeElement === trigger,
				scrollUnlocked: document.documentElement.style.overflow === ''
			};
		});
		assert.deepEqual(afterBackState, {
			restoredToTrigger: true,
			scrollUnlocked: true
		});

		// 4. Re-open sheet, verify failed email send renders role="alert" (not role="status")
		await alphaButton.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		const sendButton = page.locator('dialog[aria-label="Outreach details"] button', {
			hasText: 'Send Email'
		});
		await sendButton.waitFor({ state: 'visible' });
		await page.waitForFunction(() => {
			const btn = Array.from(
				document.querySelectorAll('dialog[aria-label="Outreach details"] button')
			).find((el) => el.textContent?.includes('Send Email'));
			return btn instanceof HTMLButtonElement && !btn.disabled;
		});
		await sendButton.click();
		const alertLocator = page.locator(
			'dialog[aria-label="Outreach details"] [role="alert"]:has-text("SMTP delivery failed.")'
		);
		await alertLocator.waitFor({ state: 'visible' });
		assert.equal(await alertLocator.count(), 1, 'Expected email send error to use role="alert"');

		// 5. Stacked ConfirmDialog over mobile sheet: Cancel & Escape restore focus to Delete group
		//    while keeping the mobile sheet open and scroll-locked
		const deleteTrigger = page.locator(
			'dialog[aria-label="Outreach details"] button[aria-label="Delete group"]'
		);
		await deleteTrigger.click();
		await page.waitForFunction(() => {
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return confirmDialog instanceof HTMLDialogElement && confirmDialog.open;
		});
		const stackedConfirmState = await page.evaluate(() => {
			const mobileSheet = document.querySelector('dialog[aria-label="Outreach details"]');
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return {
				mobileSheetStillOpen: mobileSheet instanceof HTMLDialogElement && mobileSheet.open,
				confirmIsModal:
					confirmDialog instanceof HTMLDialogElement && confirmDialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				scrollLocked: document.documentElement.style.overflow === 'hidden'
			};
		});
		assert.deepEqual(stackedConfirmState, {
			mobileSheetStillOpen: true,
			confirmIsModal: true,
			activeIsCancel: true,
			scrollLocked: true
		});

		// Cancel restores focus to Delete group and keeps mobile sheet open and locked
		await page.locator('dialog.confirm-dialog button', { hasText: 'Cancel' }).click();
		await page.waitForFunction(() => {
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return confirmDialog instanceof HTMLDialogElement && !confirmDialog.open;
		});
		const afterCancelConfirmState = await page.evaluate(() => {
			const mobileSheet = document.querySelector('dialog[aria-label="Outreach details"]');
			const trigger = document.querySelector(
				'dialog[aria-label="Outreach details"] button[aria-label="Delete group"]'
			);
			return {
				mobileSheetStillOpen: mobileSheet instanceof HTMLDialogElement && mobileSheet.open,
				restoredToDeleteTrigger: document.activeElement === trigger,
				scrollStillLocked: document.documentElement.style.overflow === 'hidden'
			};
		});
		assert.deepEqual(afterCancelConfirmState, {
			mobileSheetStillOpen: true,
			restoredToDeleteTrigger: true,
			scrollStillLocked: true
		});

		// Escape also closes only ConfirmDialog and restores focus to Delete group
		await deleteTrigger.click();
		await page.waitForFunction(() => {
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return confirmDialog instanceof HTMLDialogElement && confirmDialog.open;
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => {
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return confirmDialog instanceof HTMLDialogElement && !confirmDialog.open;
		});
		const afterEscapeConfirmState = await page.evaluate(() => {
			const mobileSheet = document.querySelector('dialog[aria-label="Outreach details"]');
			const trigger = document.querySelector(
				'dialog[aria-label="Outreach details"] button[aria-label="Delete group"]'
			);
			return {
				mobileSheetStillOpen: mobileSheet instanceof HTMLDialogElement && mobileSheet.open,
				restoredToDeleteTrigger: document.activeElement === trigger,
				scrollStillLocked: document.documentElement.style.overflow === 'hidden'
			};
		});
		assert.deepEqual(afterEscapeConfirmState, {
			mobileSheetStillOpen: true,
			restoredToDeleteTrigger: true,
			scrollStillLocked: true
		});

		// 6. Confirming deletion removes group-alpha, closes both dialogs, unlocks scroll,
		//    and moves focus to the next remaining group button (group-beta)
		await deleteTrigger.click();
		await page.waitForFunction(() => {
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return confirmDialog instanceof HTMLDialogElement && confirmDialog.open;
		});
		await page.locator('dialog.confirm-dialog button', { hasText: 'Delete group' }).click();
		await page.waitForFunction(() => {
			const betaButton = document.querySelector('button[data-outreach-group-id="group-beta"]');
			return document.activeElement === betaButton;
		});
		const afterFirstDeleteState = await page.evaluate(() => {
			const mobileSheet = document.querySelector('dialog[aria-label="Outreach details"]');
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			const alphaExists = Boolean(
				document.querySelector('button[data-outreach-group-id="group-alpha"]')
			);
			const betaButton = document.querySelector('button[data-outreach-group-id="group-beta"]');
			return {
				alphaExists,
				mobileSheetClosed: mobileSheet instanceof HTMLDialogElement && !mobileSheet.open,
				confirmClosed: confirmDialog instanceof HTMLDialogElement && !confirmDialog.open,
				scrollUnlocked: document.documentElement.style.overflow === '',
				focusedBeta: document.activeElement === betaButton
			};
		});
		assert.deepEqual(afterFirstDeleteState, {
			alphaExists: false,
			mobileSheetClosed: true,
			confirmClosed: true,
			scrollUnlocked: true,
			focusedBeta: true
		});

		// 7. Viewport resize across 64rem closes mobile sheet, unlocks scroll, and keeps group-beta
		//    selected in the desktop pane without duplicating form IDs
		const betaButton = page.locator('button[data-outreach-group-id="group-beta"]');
		await betaButton.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog[aria-label="Outreach details"]');
			const desktopHeading = document.querySelector('section[aria-label="Outreach details"] h2');
			return (
				dialog instanceof HTMLDialogElement &&
				!dialog.open &&
				desktopHeading?.textContent?.trim() === 'Mesa Rollers'
			);
		});
		const afterResizeState = await page.evaluate(() => ({
			scrollUnlocked: document.documentElement.style.overflow === '',
			subjectInputCount: document.querySelectorAll('#subject-group-beta').length
		}));
		assert.deepEqual(afterResizeState, {
			scrollUnlocked: true,
			subjectInputCount: 1
		});

		// 8. Deleting the final remaining group moves focus to input[name="q"]
		await page
			.locator('section[aria-label="Outreach details"] button[aria-label="Delete group"]')
			.click();
		await page.waitForFunction(() => {
			const confirmDialog = document.querySelector('dialog.confirm-dialog');
			return confirmDialog instanceof HTMLDialogElement && confirmDialog.open;
		});
		await page.locator('dialog.confirm-dialog button', { hasText: 'Delete group' }).click();
		await page.waitForFunction(() => {
			const searchInput = document.querySelector('input[name="q"]');
			return document.activeElement === searchInput;
		});
		const afterLastDeleteState = await page.evaluate(() => ({
			remainingGroups: document.querySelectorAll('button[data-outreach-group-id]').length,
			focusedSearchInput: document.activeElement === document.querySelector('input[name="q"]'),
			scrollUnlocked: document.documentElement.style.overflow === ''
		}));
		assert.deepEqual(afterLastDeleteState, {
			remainingGroups: 0,
			focusedSearchInput: true,
			scrollUnlocked: true
		});
	} finally {
		await page
			.evaluate(() => {
				delete (/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER);
			})
			.catch(() => {});
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/groups/[slug]/membership uses ConfirmDialog for free and paid cancellation with Cancel-first focus, Escape dismissal, busy guard, and live-region feedback', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. Paid membership cancellation shows paid billing copy and announces role="alert" on failure
		const paidMembershipData = {
			...GROUP_MEMBERSHIP_FIXTURE_DATA,
			has_stripe_subscription: true,
			my_memberships: [
				{
					id: 'mem-paid-1',
					tier_id: 'tier-custom',
					status: 'active',
					interval_unit: 'month',
					contribution_amount_cents: 1500,
					cancel_at_period_end: false,
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: '2026-06-01T00:00:00.000Z'
				}
			]
		};
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/membership/cancel',
			async (route) => {
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Billing service unavailable.' })
				});
			}
		);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/membership',
					data
				});
			},
			{ data: paidMembershipData }
		);

		const cancelMembershipBtn = page.getByRole('button', { name: 'Cancel Membership' });
		await cancelMembershipBtn.waitFor({ state: 'visible' });
		await cancelMembershipBtn.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		const paidCopyVisible = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return Boolean(
				dialog?.textContent?.includes(
					'Cancel this membership? Paid memberships remain active until the end of the current billing cycle.'
				)
			);
		});
		assert.equal(paidCopyVisible, true, 'Expected paid membership cancellation copy');

		await page.locator('dialog.confirm-dialog button', { hasText: 'Cancel membership' }).click();
		await page.waitForFunction(() => {
			const alert = document.querySelector('[role="alert"]');
			const dialog = document.querySelector('dialog.confirm-dialog');
			return (
				Boolean(alert?.textContent?.includes('Billing service unavailable.')) &&
				dialog instanceof HTMLDialogElement &&
				!dialog.open
			);
		});
		const afterErrorState = await page.evaluate(() => ({
			scrollUnlocked: document.documentElement.style.overflow === '',
			restoredToTrigger:
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Cancel Membership'
		}));
		assert.deepEqual(afterErrorState, {
			scrollUnlocked: true,
			restoredToTrigger: true
		});
		await page.unroute('**/api/groups/tempe-bicycle-action-group/membership/cancel');

		// 2. Free membership cancellation: modal state, scroll lock, Cancel-first focus, Escape/Cancel restore, busy guard, role="status"
		const freeMembershipData = {
			...GROUP_MEMBERSHIP_FIXTURE_DATA,
			has_stripe_subscription: false,
			my_memberships: [
				{
					id: 'mem-free-1',
					tier_id: 'tier-free',
					status: 'active',
					interval_unit: 'month',
					contribution_amount_cents: 0,
					cancel_at_period_end: false,
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: null
				}
			],
			program_data: {
				...GROUP_MEMBERSHIP_FIXTURE_DATA.program_data,
				tiers: [
					{
						id: 'tier-free',
						name: 'Free Community Member',
						description: 'Join for free.',
						monthly_amount_cents: 0,
						annual_amount_cents: 0,
						allow_custom_amount: false,
						is_active: true,
						is_default: true,
						billing_type: 'recurring',
						sort_order: 0
					}
				]
			}
		};

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/membership',
					data
				});
			},
			{ data: freeMembershipData }
		);

		await cancelMembershipBtn.waitFor({ state: 'visible' });
		await cancelMembershipBtn.click();

		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});

		const freeOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return {
				isNativeDialog: dialog instanceof HTMLDialogElement,
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				scrollLocked: document.documentElement.style.overflow === 'hidden',
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep membership',
				hasFreeCopy: Boolean(
					dialog?.textContent?.includes(
						'Cancel this free membership? Your membership will end immediately.'
					)
				)
			};
		});
		assert.deepEqual(freeOpenState, {
			isNativeDialog: true,
			isModal: true,
			scrollLocked: true,
			activeIsCancel: true,
			hasFreeCopy: true
		});
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');

		// Escape closes dialog, unlocks scroll, and restores focus to Cancel Membership
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const afterEscapeState = await page.evaluate(() => ({
			scrollUnlocked: document.documentElement.style.overflow === '',
			restoredToTrigger:
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Cancel Membership'
		}));
		assert.deepEqual(afterEscapeState, {
			scrollUnlocked: true,
			restoredToTrigger: true
		});

		// Cancel button also closes dialog, unlocks scroll, and restores focus to Cancel Membership
		await cancelMembershipBtn.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		await page.locator('dialog.confirm-dialog button', { hasText: 'Keep membership' }).click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return dialog instanceof HTMLDialogElement && !dialog.open;
		});
		const afterCancelBtnState = await page.evaluate(() => ({
			scrollUnlocked: document.documentElement.style.overflow === '',
			restoredToTrigger:
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Cancel Membership'
		}));
		assert.deepEqual(afterCancelBtnState, {
			scrollUnlocked: true,
			restoredToTrigger: true
		});

		// Confirming free cancellation shows busy state, ignores Escape & duplicate clicks, then announces role="status"
		let cancelRequestCount = 0;
		const cancelDeferred = {
			release: () => {}
		};
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/membership/cancel',
			async (route) => {
				cancelRequestCount += 1;
				await new Promise((resolvePromise) => {
					cancelDeferred.release = () => resolvePromise(undefined);
				});
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ ok: true })
				});
			}
		);

		await cancelMembershipBtn.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			return dialog instanceof HTMLDialogElement && dialog.open;
		});
		const confirmCancelBtn = page.locator('dialog.confirm-dialog button', {
			hasText: 'Cancel membership'
		});
		await confirmCancelBtn.click();
		await page.waitForFunction(() => {
			const btn = document.querySelector('dialog.confirm-dialog button[aria-busy="true"]');
			return btn instanceof HTMLButtonElement && btn.disabled;
		});
		await page.keyboard.press('Escape');
		const busyState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog');
			const busyBtn = document.querySelector('dialog.confirm-dialog button[aria-busy="true"]');
			return {
				stillOpenWhileBusy: dialog instanceof HTMLDialogElement && dialog.open,
				busyText: busyBtn?.textContent?.trim() || ''
			};
		});
		assert.deepEqual(busyState, {
			stillOpenWhileBusy: true,
			busyText: 'Cancelling…'
		});

		cancelDeferred.release();
		await page.waitForFunction(() => {
			const banner = document.querySelector('[role="status"]');
			return Boolean(banner?.textContent?.includes('Your membership has been cancelled.'));
		});
		assert.equal(cancelRequestCount, 1);
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page
			.unroute('**/api/groups/tempe-bicycle-action-group/membership/cancel')
			.catch(() => {});
		await page.close();
	}
});

test('RideEditor management uses ConfirmDialog for unsaved tab switches and ride or series deletion with Cancel-first focus, Escape dismissal, and focus restoration', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	const seriesRideProps = {
		pageTitle: 'Manage Tempe Sunrise Loop',
		manageMode: true,
		currentUser: { id: 'host-1', email: 'host@3fp.org' },
		initialRide: {
			activity: {
				id: 'ride-a11y-1',
				slug: 'tempe-sunrise-loop',
				title: 'Tempe Sunrise Loop',
				status: 'published',
				timezone: 'America/Phoenix',
				starts_at: '2026-12-12T14:00:00.000Z',
				ends_at: '2026-12-12T16:00:00.000Z',
				start_location_name: 'Tempe Beach Park',
				image_urls: []
			},
			rideDetails: {
				participant_visibility: 'public',
				difficulty_level_ids: [],
				riding_discipline_ids: []
			},
			recurrenceRule: {
				frequency: 'weekly',
				interval_count: 1,
				by_weekdays: [6]
			},
			occurrences: [
				{
					id: 'occ-1',
					starts_at: '2026-12-12T14:00:00.000Z',
					ends_at: '2026-12-12T16:00:00.000Z',
					status: 'scheduled',
					title_override: '',
					start_location_name: 'Tempe Beach Park',
					rsvps: []
				}
			],
			hosts: [],
			emailTemplates: []
		},
		difficultyLevels: [],
		ridingDisciplines: [],
		hostGroups: []
	};

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/ride-editor',
					data: {},
					componentProps
				});
			},
			{ componentProps: seriesRideProps }
		);

		// 1. Dirty Edit One Occurrence tab -> warning ConfirmDialog, Cancel-first focus, Escape preserves edits & restores focus
		await page.getByRole('button', { name: 'Edit One Occurrence' }).click();
		await page.locator('select').first().selectOption('occ-1');
		await page.getByLabel('Title override').fill('Canal Detour Draft');
		const seriesDetailsTab = page.getByRole('button', { name: 'Series Details' });
		await seriesDetailsTab.click();

		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return dialog instanceof HTMLDialogElement;
		});
		const tabSwitchOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				scrollLocked: document.documentElement.style.overflow === 'hidden',
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep editing',
				hasUnsavedCopy: Boolean(
					dialog?.textContent?.includes('You have unsaved edits in this tab. Leave without saving?')
				)
			};
		});
		assert.deepEqual(tabSwitchOpenState, {
			isModal: true,
			scrollLocked: true,
			activeIsCancel: true,
			hasUnsavedCopy: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterTabEscapeState = await page.evaluate(() => ({
			scrollUnlocked: document.documentElement.style.overflow === '',
			restoredToTrigger:
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Series Details'
		}));
		assert.deepEqual(afterTabEscapeState, {
			scrollUnlocked: true,
			restoredToTrigger: true
		});
		assert.equal(await page.getByLabel('Title override').inputValue(), 'Canal Detour Draft');

		// Confirming tab switch moves to Email Participants, then test dirty Email tab too
		await page.getByRole('button', { name: 'Email Participants' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Leave tab' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.getByRole('button', { name: 'Email Participants' }).getAttribute('aria-pressed'),
			'true'
		);

		await page.getByLabel('Subject').fill('Weather update');
		await page.getByRole('button', { name: 'Hosts and Participants' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await page.getByLabel('Subject').inputValue(), 'Weather update');
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Hosts and Participants'
			),
			true
		);

		// Confirm leaving dirty Email tab back to Series Details
		await seriesDetailsTab.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Leave tab' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));

		// 2. Delete ride series -> danger ConfirmDialog, Cancel-first focus, Escape restores focus, busy & error alert
		const deleteSeriesBtn = page.getByRole('button', { name: 'Delete series' });
		await deleteSeriesBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const deleteSeriesOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				scrollLocked: document.documentElement.style.overflow === 'hidden',
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasSeriesCopy: Boolean(
					dialog?.textContent?.includes('Delete ride series?') &&
					dialog?.textContent?.includes('This action cannot be undone.')
				)
			};
		});
		assert.deepEqual(deleteSeriesOpenState, {
			isModal: true,
			scrollLocked: true,
			activeIsCancel: true,
			hasSeriesCopy: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterDeleteEscapeState = await page.evaluate(() => ({
			scrollUnlocked: document.documentElement.style.overflow === '',
			restoredToTrigger:
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.includes('Delete series')
		}));
		assert.deepEqual(afterDeleteEscapeState, {
			scrollUnlocked: true,
			restoredToTrigger: true
		});

		let deleteRequests = 0;
		const deleteDeferred = {
			release: () => {}
		};
		await page.route('**/api/rides/ride-a11y-1', async (route) => {
			if (route.request().method() === 'DELETE') {
				deleteRequests += 1;
				await new Promise((resolvePromise) => {
					deleteDeferred.release = () => resolvePromise(undefined);
				});
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Unable to delete right now.' })
				});
				return;
			}
			await route.continue();
		});

		await deleteSeriesBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Delete series' }).click();
		await page.waitForFunction(() => {
			const btn = document.querySelector('dialog.confirm-dialog[open] button[aria-busy="true"]');
			return btn instanceof HTMLButtonElement && btn.disabled;
		});
		await page.keyboard.press('Escape');
		assert.equal(
			await page.evaluate(() => Boolean(document.querySelector('dialog.confirm-dialog[open]'))),
			true,
			'Escape must be ignored while delete request is in flight'
		);

		deleteDeferred.release();
		await page.waitForFunction(() => {
			const alert = document.querySelector('[role="alert"]');
			return (
				Boolean(alert?.textContent?.includes('Unable to delete right now.')) &&
				!document.querySelector('dialog.confirm-dialog[open]')
			);
		});
		assert.equal(deleteRequests, 1);
		assert.equal(
			await page.evaluate(
				() =>
					document.documentElement.style.overflow === '' &&
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.includes('Delete series')
			),
			true
		);
		await page.unroute('**/api/rides/ride-a11y-1');

		// 3. Single ride deletion shows single-ride copy and issues DELETE /api/rides/ride-a11y-single
		let singleDeleteCount = 0;
		await page.route('**/api/rides/ride-a11y-single', async (route) => {
			if (route.request().method() === 'DELETE') {
				singleDeleteCount += 1;
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ ok: true })
				});
				return;
			}
			await route.continue();
		});

		const singleRideProps = {
			...seriesRideProps,
			initialRide: {
				...seriesRideProps.initialRide,
				activity: {
					...seriesRideProps.initialRide.activity,
					id: 'ride-a11y-single',
					slug: 'tempe-single-ride',
					title: 'Tempe Single Ride'
				},
				recurrenceRule: null
			}
		};
		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/ride-editor',
					data: {},
					componentProps
				});
			},
			{ componentProps: singleRideProps }
		);

		await page.getByRole('button', { name: 'Delete ride' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const singleRideCopyOk = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(
				dialog?.textContent?.includes('Delete ride?') &&
				dialog?.textContent?.includes('Delete this ride?')
			);
		});
		assert.equal(singleRideCopyOk, true, 'Expected single-ride delete copy');

		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Delete ride' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(singleDeleteCount, 1);
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.unroute('**/api/rides/ride-a11y-1').catch(() => {});
		await page.unroute('**/api/rides/ride-a11y-single').catch(() => {});
		await page.close();
	}
});

test('/groups/[slug]/manage/presence uses ConfirmDialog for owners, invites, templates, pages, discard, delete, and reset with Cancel-first focus, Escape dismissal, busy guards, and form submission preservation', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const presenceData = {
			...GROUP_MANAGE_PRESENCE_FIXTURE_DATA,
			owners: [
				{ user_id: 'admin-1', email: 'organizer@tbag.org' },
				{ user_id: 'owner-2', email: 'coowner@tbag.org' }
			],
			pendingOwnerInvites: [{ id: 'invite-1', invited_email: 'pending@tbag.org' }]
		};

		let removeOwnerRequests = 0;
		let releaseRemoveOwner = () => {};
		await page.route('**/api/groups/tempe-bicycle-action-group/owners/remove', async (route) => {
			removeOwnerRequests += 1;
			await new Promise((resolvePromise) => {
				releaseRemoveOwner = () => resolvePromise(undefined);
			});
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			});
		});

		let revokeInviteRequests = 0;
		let releaseRevokeInvite = () => {};
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/owners/invites/revoke',
			async (route) => {
				revokeInviteRequests += 1;
				await new Promise((resolvePromise) => {
					releaseRevokeInvite = () => resolvePromise(undefined);
				});
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ ok: true })
				});
			}
		);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/presence',
					data
				});
			},
			{ data: presenceData }
		);

		// 1. Remove owner: modal open, Cancel-first focus, Escape restore, busy guard on dialog & row button
		const removeOwnerBtn = page.getByRole('button', { name: 'Remove', exact: true });
		await removeOwnerBtn.waitFor({ state: 'visible' });
		await removeOwnerBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const removeOwnerOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				scrollLocked: document.documentElement.style.overflow === 'hidden',
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				mentionsOwner: Boolean(dialog?.textContent?.includes('coowner@tbag.org'))
			};
		});
		assert.deepEqual(removeOwnerOpenState, {
			isModal: true,
			scrollLocked: true,
			activeIsCancel: true,
			mentionsOwner: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.documentElement.style.overflow === '' &&
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Remove'
			),
			true,
			'Expected Escape to unlock scroll and restore focus to Remove owner button'
		);

		await removeOwnerBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove owner' }).click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(dialog?.textContent?.includes('Removing…'));
		});
		const removeOwnerBusyState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const dialogButtons = Array.from(dialog?.querySelectorAll('button') || []);
			const rowBtn = Array.from(document.querySelectorAll('button')).find(
				(button) =>
					!button.closest('dialog.confirm-dialog') && button.textContent?.trim() === 'Removing…'
			);
			return {
				allDialogButtonsDisabled:
					dialogButtons.length >= 2 && dialogButtons.every((button) => button.disabled),
				rowButtonDisabled: rowBtn instanceof HTMLButtonElement && rowBtn.disabled
			};
		});
		assert.deepEqual(removeOwnerBusyState, {
			allDialogButtonsDisabled: true,
			rowButtonDisabled: true
		});
		releaseRemoveOwner?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(removeOwnerRequests, 1);
		assert.equal(
			await page.evaluate(() =>
				Boolean(document.body.textContent?.includes('Owner coowner@tbag.org removed.'))
			),
			true
		);

		// 2. Revoke owner invite: modal open, Cancel-first focus, Escape restore, busy guard
		const revokeInviteBtn = page.getByRole('button', { name: 'Revoke', exact: true });
		await revokeInviteBtn.waitFor({ state: 'visible' });
		await revokeInviteBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(
			await page.evaluate(() => {
				const dialog = document.querySelector('dialog.confirm-dialog[open]');
				return (
					dialog instanceof HTMLDialogElement &&
					dialog.matches(':modal') &&
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel' &&
					Boolean(dialog.textContent?.includes('pending@tbag.org'))
				);
			}),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Revoke'
			),
			true
		);
		await revokeInviteBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Revoke invitation' })
			.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(dialog?.textContent?.includes('Revoking…'));
		});
		const revokeBusyState = await page.evaluate(() => {
			const rowBtn = Array.from(document.querySelectorAll('button')).find(
				(button) =>
					!button.closest('dialog.confirm-dialog') && button.textContent?.trim() === 'Revoking…'
			);
			return rowBtn instanceof HTMLButtonElement && rowBtn.disabled;
		});
		assert.equal(revokeBusyState, true, 'Expected Revoke trigger button disabled while revoking');
		releaseRevokeInvite?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(revokeInviteRequests, 1);

		// 3. Remove selected page, 4. Apply site template, & 5. Discard pending changes
		await page.locator('#presence-view-builder').click();

		// Select About Us page and test Remove page ConfirmDialog
		await page.getByRole('tab', { name: /About Us/ }).click();
		const removePageBtn = page.getByRole('button', { name: 'Remove page' });
		await removePageBtn.waitFor({ state: 'visible' });
		await removePageBtn.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return (
				dialog instanceof HTMLDialogElement &&
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Cancel'
			);
		});
		assert.equal(
			await page.evaluate(() => {
				const dialog = document.querySelector('dialog.confirm-dialog[open]');
				return Boolean(dialog?.textContent?.includes('About Us'));
			}),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.includes('Remove page')
			),
			true
		);
		await removePageBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove page' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await page.getByRole('tab', { name: /About Us/ }).count(), 0);

		// Apply site template ConfirmDialog
		const firstTemplateBtn = page.getByRole('button', { name: 'Use this template' }).first();
		await firstTemplateBtn.waitFor({ state: 'visible' });
		await firstTemplateBtn.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return (
				dialog instanceof HTMLDialogElement &&
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Cancel'
			);
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Use this template'
			),
			true
		);
		await firstTemplateBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Apply template' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));

		// Discard changes in persistent publish bar
		const discardBtn = page.getByRole('button', { name: 'Discard changes' });
		await discardBtn.waitFor({ state: 'visible' });
		await discardBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep editing'
			),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Discard changes'
			),
			true
		);
		await discardBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Discard changes' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await discardBtn.count(), 0, 'Expected dirty state to clear after discard');

		// 6. Reset to defaults (formaction="?/reset" via enhancePresenceStudioForm)
		await page.locator('#presence-view-more').click();
		await page.evaluate(() => {
			/** @type {any} */ (window).__RESET_ACTIONS = [];
			/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = async ({ action }) => {
				/** @type {any} */ (window).__RESET_ACTIONS.push(action);
				return { type: 'success', data: {} };
			};
		});
		const resetBtn = page.getByRole('button', { name: 'Reset to defaults' });
		await resetBtn.waitFor({ state: 'visible' });
		await resetBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel'
			),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.includes('Reset to defaults')
			),
			true
		);
		assert.deepEqual(
			await page.evaluate(() => /** @type {any} */ (window).__RESET_ACTIONS),
			[],
			'Cancel must not submit ?/reset'
		);

		await resetBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Reset to defaults' })
			.click();
		await page.waitForFunction(() => /** @type {any} */ (window).__RESET_ACTIONS.length === 1);
		assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).__RESET_ACTIONS), [
			'?/reset'
		]);

		// 7. Delete from display (native form submission action="?/delete" with submitting enabled)
		await page.evaluate(() => {
			/** @type {any} */ (window).__DELETE_SUBMIT_COUNT = 0;
			const deleteForm = document.querySelector('form[action="?/delete"]');
			deleteForm?.addEventListener('submit', (event) => {
				if (!event.defaultPrevented) {
					/** @type {any} */ (window).__DELETE_SUBMIT_COUNT += 1;
					event.preventDefault();
				}
			});
		});

		const deleteGroupBtn = page.getByRole('button', { name: 'Delete from display' });
		await deleteGroupBtn.waitFor({ state: 'visible' });
		await deleteGroupBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel' &&
					/** @type {any} */ (window).__DELETE_SUBMIT_COUNT === 0
			),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.includes('Delete from display') &&
					/** @type {any} */ (window).__DELETE_SUBMIT_COUNT === 0
			),
			true
		);

		await deleteGroupBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Delete from display' })
			.click();
		await page.waitForFunction(() => /** @type {any} */ (window).__DELETE_SUBMIT_COUNT === 1);
		const deleteAfterConfirm = await page.evaluate(() => {
			const submitBtn = document.querySelector('form[action="?/delete"] button[type="submit"]');
			return {
				submits: /** @type {any} */ (window).__DELETE_SUBMIT_COUNT,
				disabled: submitBtn instanceof HTMLButtonElement && submitBtn.disabled
			};
		});
		assert.deepEqual(deleteAfterConfirm, { submits: 1, disabled: true });
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page
			.evaluate(() => {
				/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = null;
			})
			.catch(() => {});
		await page.unroute('**/api/groups/tempe-bicycle-action-group/owners/remove').catch(() => {});
		await page
			.unroute('**/api/groups/tempe-bicycle-action-group/owners/invites/revoke')
			.catch(() => {});
		await page.close();
	}
});

test('GroupStripePaymentCard uses ConfirmDialog for Stripe disconnect with active-billing guard, Cancel-first focus, Escape dismissal, and busy guard', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. Active billing guard blocks inline before opening ConfirmDialog
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/presence',
					data
				});
			},
			{
				data: {
					...GROUP_MANAGE_PRESENCE_FIXTURE_DATA,
					donation_account: {
						connected: true,
						charges_enabled: true,
						stripe_account_id: 'acct_test_blocked',
						stripe_account_email: 'treasurer@tbag.org'
					},
					membership_billing_guard: {
						active_paid_tier_count: 1,
						active_subscription_count: 2
					}
				}
			}
		);

		const stripeCard = page.getByTestId('group-stripe-payment-card');
		await stripeCard.getByRole('button', { name: 'Disconnect' }).click();
		await page.getByTestId('stripe-disconnect-guard-alert').waitFor({ state: 'visible' });
		assert.equal(
			await page.evaluate(() => Boolean(document.querySelector('dialog.confirm-dialog[open]'))),
			false,
			'Active billing guard must block before opening ConfirmDialog'
		);

		// 2. Without active billing, Disconnect opens ConfirmDialog with account detail, Cancel-first focus, Escape restore, and busy guard
		let disconnectRequests = 0;
		let releaseDisconnect = () => {};
		await page.route('**/api/donations/connect/disconnect', async (route) => {
			disconnectRequests += 1;
			await new Promise((resolvePromise) => {
				releaseDisconnect = () => resolvePromise(undefined);
			});
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ ok: true })
			});
		});

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/presence',
					data
				});
			},
			{
				data: {
					...GROUP_MANAGE_PRESENCE_FIXTURE_DATA,
					donation_account: {
						connected: true,
						charges_enabled: true,
						stripe_account_id: 'acct_test_123',
						stripe_account_email: 'treasurer@tbag.org'
					},
					membership_billing_guard: null
				}
			}
		);

		const disconnectBtn = stripeCard.getByRole('button', { name: 'Disconnect' });
		await disconnectBtn.waitFor({ state: 'visible' });
		await disconnectBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const openState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				showsAccount: Boolean(dialog?.textContent?.includes('treasurer@tbag.org'))
			};
		});
		assert.deepEqual(openState, {
			isModal: true,
			activeIsCancel: true,
			showsAccount: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Disconnect'
			),
			true
		);

		await disconnectBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Disconnect Stripe' })
			.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(dialog?.textContent?.includes('Disconnecting…'));
		});
		assert.equal(
			await page.evaluate(() => {
				const btn = Array.from(
					document.querySelectorAll('[data-testid="group-stripe-payment-card"] button')
				).find((candidate) => candidate.textContent?.trim() === 'Disconnecting…');
				return btn instanceof HTMLButtonElement && btn.disabled;
			}),
			true
		);
		releaseDisconnect?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(disconnectRequests, 1);
		assert.equal(
			await page.evaluate(() =>
				Boolean(
					document
						.querySelector('[data-testid="group-stripe-payment-card"]')
						?.textContent?.includes('Stripe account disconnected.')
				)
			),
			true
		);
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.unroute('**/api/donations/connect/disconnect').catch(() => {});
		await page.close();
	}
});

test('GroupSiteDomainManager uses ConfirmDialog for refund, remove, and pause auto-renewal while keeping enable auto-renew immediate', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const fixtureDomains = [
			{
				domain: 'club.bike',
				source: 'registered',
				status: 'active',
				auto_renew: true
			},
			{
				domain: 'manual.bike',
				source: 'registered',
				status: 'active',
				auto_renew: false
			},
			{
				domain: 'rides.club.org',
				source: 'external',
				status: 'pending',
				auto_renew: false
			}
		];
		const fixtureOrders = [
			{
				id: 'order-refund-1',
				requested_domain: 'stranded.bike',
				status: 'failed',
				total_cents: 1576,
				paid_at: '2026-12-01T00:00:00Z',
				last_error: 'Timed out before registrar confirmation.'
			}
		];

		await page.route('**/api/groups/tempe-bicycle-action-group/domains', async (route) => {
			if (route.request().method() === 'GET') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { domains: fixtureDomains, orders: fixtureOrders } })
				});
				return;
			}
			await route.continue();
		});

		let pauseRenewalRequests = 0;
		let releasePauseRenewal = () => {};
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/domains/club.bike/renewal',
			async (route) => {
				pauseRenewalRequests += 1;
				await new Promise((resolvePromise) => {
					releasePauseRenewal = () => resolvePromise(undefined);
				});
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { autoRenew: false } })
				});
			}
		);

		let enableRenewalRequests = 0;
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/domains/manual.bike/renewal',
			async (route) => {
				enableRenewalRequests += 1;
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { autoRenew: true } })
				});
			}
		);

		let removeDomainRequests = 0;
		let releaseRemoveDomain = () => {};
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/domains/rides.club.org',
			async (route) => {
				if (route.request().method() === 'DELETE') {
					removeDomainRequests += 1;
					await new Promise((resolvePromise) => {
						releaseRemoveDomain = () => resolvePromise(undefined);
					});
					await route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify({ data: { removed: true } })
					});
					return;
				}
				await route.continue();
			}
		);

		let refundOrderRequests = 0;
		let releaseRefundOrder = () => {};
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/domains/orders/order-refund-1/recover',
			async (route) => {
				refundOrderRequests += 1;
				await new Promise((resolvePromise) => {
					releaseRefundOrder = () => resolvePromise(undefined);
				});
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: {
							order: {
								...fixtureOrders[0],
								status: 'refunded'
							}
						}
					})
				});
			}
		);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/presence',
					data
				});
			},
			{
				data: {
					...GROUP_MANAGE_PRESENCE_FIXTURE_DATA,
					initialView: 'address',
					siteDomains: fixtureDomains,
					siteDomainOrders: fixtureOrders
				}
			}
		);

		// 1. Pause renewal opens ConfirmDialog with Cancel-first focus, Escape restore, and busy guard
		const pauseBtn = page.getByRole('button', { name: 'Pause renewal' });
		await pauseBtn.waitFor({ state: 'visible' });
		await pauseBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(
			await page.evaluate(() => {
				const dialog = document.querySelector('dialog.confirm-dialog[open]');
				return (
					dialog instanceof HTMLDialogElement &&
					dialog.matches(':modal') &&
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel' &&
					Boolean(dialog.textContent?.includes('club.bike'))
				);
			}),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Pause renewal'
			),
			true
		);

		await pauseBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Pause renewal' }).click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(dialog?.textContent?.includes('Pausing…'));
		});
		releasePauseRenewal?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(pauseRenewalRequests, 1);

		// 2. Enabling auto-renew runs immediately without opening ConfirmDialog
		const enableRenewBtn = page.getByRole('button', { name: 'Auto-renew', exact: true });
		await enableRenewBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.body.textContent?.includes('Auto-renew enabled for manual.bike.'))
		);
		assert.equal(enableRenewalRequests, 1);
		assert.equal(
			await page.evaluate(() => Boolean(document.querySelector('dialog.confirm-dialog[open]'))),
			false
		);

		// 3. Remove domain opens ConfirmDialog with Cancel-first focus, Escape restore, and busy guard
		const removeDomainBtn = page.getByRole('button', { name: 'Remove rides.club.org' });
		await removeDomainBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(
			await page.evaluate(() => {
				const dialog = document.querySelector('dialog.confirm-dialog[open]');
				return (
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel' &&
					Boolean(dialog?.textContent?.includes('rides.club.org'))
				);
			}),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.getAttribute('aria-label') === 'Remove rides.club.org'
			),
			true
		);

		await removeDomainBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove domain' }).click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(dialog?.textContent?.includes('Removing…'));
		});
		releaseRemoveDomain?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(removeDomainRequests, 1);

		// 4. Refund domain order opens ConfirmDialog with Cancel-first focus, Escape restore, and busy guard
		const refundBtn = page.getByRole('button', { name: 'Refund payment' });
		await refundBtn.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return (
				dialog instanceof HTMLDialogElement &&
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Cancel'
			);
		});
		assert.equal(
			await page.evaluate(() => {
				const dialog = document.querySelector('dialog.confirm-dialog[open]');
				return Boolean(dialog?.textContent?.includes('stranded.bike'));
			}),
			true
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Refund payment'
			),
			true
		);

		await refundBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Refund payment' }).click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(dialog?.textContent?.includes('Refunding…'));
		});
		releaseRefundOrder?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(refundOrderRequests, 1);
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.unroute('**/api/groups/tempe-bicycle-action-group/domains').catch(() => {});
		await page
			.unroute('**/api/groups/tempe-bicycle-action-group/domains/club.bike/renewal')
			.catch(() => {});
		await page
			.unroute('**/api/groups/tempe-bicycle-action-group/domains/manual.bike/renewal')
			.catch(() => {});
		await page
			.unroute('**/api/groups/tempe-bicycle-action-group/domains/rides.club.org')
			.catch(() => {});
		await page
			.unroute('**/api/groups/tempe-bicycle-action-group/domains/orders/order-refund-1/recover')
			.catch(() => {});
		await page.close();
	}
});

test('/groups/[slug]/manage/email uses ConfirmDialog for send-now, schedule, draft discard, campaign cancel, and sender removal with Cancel-first focus, structured details, busy guards, and surviving focus', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	/** @param {import('playwright').Dialog} dialog */
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	const emailRouteData = {
		group: {
			id: 'group-tbag',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			tagline: 'Safer streets and better bicycling.',
			website_url: 'https://tbag.example.org'
		},
		canManageSiteDomains: true,
		defaultActionUrl: 'https://3fp.org/groups/tempe-bicycle-action-group',
		senderDomains: [
			{
				id: 'sender-1',
				domain: 'tbag.example.org',
				from_name: 'Tempe Bicycle Action Group',
				from_email_address: 'rides@tbag.example.org',
				formatted_from_address: 'Tempe Bicycle Action Group <rides@tbag.example.org>',
				ses_verified_for_sending: true,
				is_default: true,
				verification_status: 'verified',
				dns_records: []
			},
			{
				id: 'sender-2',
				domain: 'events.tbag.example.org',
				from_name: 'TBAG Events',
				from_email_address: 'events@events.tbag.example.org',
				formatted_from_address: 'TBAG Events <events@events.tbag.example.org>',
				ses_verified_for_sending: true,
				is_default: false,
				verification_status: 'verified',
				dns_records: []
			}
		],
		emailHistory: [
			{
				id: 'camp-sched-1',
				campaign_name: 'May Ride Reminder',
				subject_template: 'May Community Ride Reminder',
				status: 'scheduled',
				sent_count: 0,
				created_at: '2026-04-20T12:00:00.000Z',
				scheduled_at: '2027-05-01T15:00:00.000Z'
			}
		],
		audienceSummary: {
			active: 42,
			past_due: 3,
			cancelled: 5,
			newsletter: 18,
			total: 68
		},
		siteDomains: [],
		welcomeFailures: [],
		initialView: 'compose'
	};

	let sendNowRequestCount = 0;
	let cancelCampaignRequestCount = 0;
	let deleteSenderRequestCount = 0;
	let releaseSendNow = () => {};
	const sendNowGate = new Promise((resolvePromise) => {
		releaseSendNow = () => resolvePromise(undefined);
	});
	/** @type {any[]} */
	let historyState = structuredClone(emailRouteData.emailHistory);
	/** @type {any[]} */
	let sendersState = structuredClone(emailRouteData.senderDomains);

	try {
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/membership/emails',
			async (route) => {
				if (route.request().method() === 'POST') {
					await route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify({ data: { id: 'camp-new-1', status: 'draft' } })
					});
					return;
				}
				await route.continue();
			}
		);
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/membership/emails/history',
			async (route) => {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: historyState })
				});
			}
		);
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/membership/emails/camp-new-1/send-now',
			async (route) => {
				sendNowRequestCount += 1;
				await sendNowGate;
				historyState = [
					{
						id: 'camp-new-1',
						campaign_name: 'Spring Newsletter',
						subject_template: 'Spring Ride Updates',
						status: 'sent',
						sent_count: 42,
						created_at: '2026-04-21T12:00:00.000Z',
						scheduled_at: null
					},
					...historyState
				];
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { sent_count: 42 } })
				});
			}
		);
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/membership/emails/camp-sched-1/cancel',
			async (route) => {
				cancelCampaignRequestCount += 1;
				historyState = historyState.map((item) =>
					item.id === 'camp-sched-1' ? { ...item, status: 'cancelled' } : item
				);
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { id: 'camp-sched-1', status: 'cancelled' } })
				});
			}
		);
		await page.route('**/api/groups/tempe-bicycle-action-group/email/domains', async (route) => {
			if (route.request().method() === 'GET') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: sendersState })
				});
				return;
			}
			await route.continue();
		});
		await page.route(
			'**/api/groups/tempe-bicycle-action-group/email/domains/sender-2',
			async (route) => {
				if (route.request().method() === 'DELETE') {
					deleteSenderRequestCount += 1;
					sendersState = sendersState.filter((row) => row.id !== 'sender-2');
					await route.fulfill({
						status: 200,
						contentType: 'application/json',
						body: JSON.stringify({ data: { deleted: true } })
					});
					return;
				}
				await route.continue();
			}
		);

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/email',
					data
				});
			},
			{ data: emailRouteData }
		);

		// 1. Dirty draft -> "New email" opens warning ConfirmDialog, Cancel-first focus, Escape restores focus
		const subjectInput = page.locator('#email-subject-input');
		await subjectInput.waitFor({ state: 'visible' });
		await subjectInput.fill('Spring Ride Updates');

		const newEmailBtn = page.getByRole('button', { name: 'New email' });
		await newEmailBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const discardOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep editing',
				hasTitle: Boolean(dialog?.textContent?.includes('Discard unsaved draft?'))
			};
		});
		assert.deepEqual(discardOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterDiscardEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'New email'
		);
		assert.equal(afterDiscardEscape, true, 'Escape must restore focus to New email button');
		assert.equal(await subjectInput.inputValue(), 'Spring Ride Updates');

		// 2. Review & send -> Send now opens danger ConfirmDialog with structured details + warning, Escape restores focus, busy guard blocks dismissal
		await page.getByRole('tab', { name: /Review & send/i }).click();
		const sendNowBtn = page.getByRole('button', { name: /Send now to 42/i });
		await sendNowBtn.waitFor({ state: 'visible' });
		await sendNowBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const sendNowDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasRecipients: text.includes('42 people'),
				hasSubject: text.includes('Spring Ride Updates'),
				hasSender: text.includes('rides@tbag.example.org'),
				hasIrreversibleWarning: text.includes('cannot be undone')
			};
		});
		assert.deepEqual(sendNowDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasRecipients: true,
			hasSubject: true,
			hasSender: true,
			hasIrreversibleWarning: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterSendEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				Boolean(document.activeElement.textContent?.includes('Send now to 42'))
		);
		assert.equal(afterSendEscape, true, 'Escape must restore focus to Send now trigger');

		// Confirm send-now and verify busy guard while in flight
		await sendNowBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Send now' }).click();
		await page.waitForFunction(() => {
			const btn = document.querySelector('dialog.confirm-dialog[open] button[aria-busy="true"]');
			return btn instanceof HTMLButtonElement && btn.disabled;
		});
		await page.keyboard.press('Escape');
		const sendBusyState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const busyBtn = document.querySelector(
				'dialog.confirm-dialog[open] button[aria-busy="true"]'
			);
			return {
				stillOpenWhileBusy: dialog instanceof HTMLDialogElement && dialog.open,
				busyText: busyBtn?.textContent?.trim() || ''
			};
		});
		assert.deepEqual(sendBusyState, {
			stillOpenWhileBusy: true,
			busyText: 'Sending…'
		});
		releaseSendNow();
		await page.waitForFunction(() => {
			const statuses = Array.from(document.querySelectorAll('[role="status"]'));
			return (
				statuses.some((el) => el.textContent?.includes('Email sent to 42 people.')) &&
				!document.querySelector('dialog.confirm-dialog[open]')
			);
		});
		assert.equal(sendNowRequestCount, 1);

		// 3. Campaigns tab -> Cancel scheduled campaign removes Cancel button and keeps focus connected
		const cancelCampaignBtn = page
			.locator('#email-panel-campaigns button', { hasText: /^Cancel$/ })
			.first();
		await cancelCampaignBtn.waitFor({ state: 'visible' });
		await cancelCampaignBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Cancel email' }).click();
		await page.waitForFunction(() => {
			const statuses = Array.from(document.querySelectorAll('[role="status"]'));
			return (
				statuses.some((el) => el.textContent?.includes('Scheduled email cancelled.')) &&
				!document.querySelector('dialog.confirm-dialog[open]')
			);
		});
		assert.equal(cancelCampaignRequestCount, 1);
		const afterCancelCampaignFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			activeId: document.activeElement?.id || ''
		}));
		assert.deepEqual(afterCancelCampaignFocus, {
			connected: true,
			notBody: true,
			activeId: 'email-campaigns-heading'
		});

		// 4. Sender setup tab -> Remove sender shows sender address in details, removes row, and keeps focus on #email-senders-heading
		await page.getByRole('tab', { name: /Sender setup/i }).click();
		const removeSecondSenderBtn = page
			.locator('#email-panel-senders article', { hasText: 'events@events.tbag.example.org' })
			.getByRole('button', { name: 'Remove' });
		await removeSecondSenderBtn.waitFor({ state: 'visible' });
		await removeSecondSenderBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const removeSenderDialogOk = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			return Boolean(
				dialog?.textContent?.includes('Remove sender?') &&
				dialog?.textContent?.includes('events@events.tbag.example.org')
			);
		});
		assert.equal(removeSenderDialogOk, true, 'Expected sender address in removeSender dialog');
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove sender' }).click();
		await page.waitForFunction(() => {
			const statuses = Array.from(document.querySelectorAll('[role="status"]'));
			return (
				statuses.some((el) =>
					el.textContent?.includes('Removed events@events.tbag.example.org.')
				) && !document.querySelector('dialog.confirm-dialog[open]')
			);
		});
		assert.equal(deleteSenderRequestCount, 1);
		const afterRemoveSenderFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			activeId: document.activeElement?.id || ''
		}));
		assert.deepEqual(afterRemoveSenderFocus, {
			connected: true,
			notBody: true,
			activeId: 'email-senders-heading'
		});
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.unroute('**/api/groups/tempe-bicycle-action-group/**').catch(() => {});
		await page.close();
	}
});

test('/groups/[slug]/manage/membership uses ConfirmDialog for tier removal, starter tier import, and custom question deletion with Cancel-first focus, Escape dismissal, structured details, and surviving focus', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	/** @param {import('playwright').Dialog} dialog */
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	const membershipManageData = {
		...GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA,
		initial_view: 'program',
		program_data: {
			...GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA.program_data,
			program: {
				...GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA.program_data.program,
				access_mode: 'private_request'
			},
			tiers: [
				{
					id: 'tier-advocate',
					name: 'Advocate Rider',
					description: 'Supports local bike lanes.',
					monthly_amount_cents: 1000,
					annual_amount_cents: 10000,
					allow_custom_amount: false,
					min_amount_cents: null,
					is_active: true,
					is_default: true,
					sort_order: 0
				}
			],
			form_fields: [
				{
					id: 'field-bike-type',
					field_type: 'text',
					label: 'Primary bike type',
					help_text: 'Tell us what you ride.',
					required: false,
					active: true,
					sort_order: 0,
					options_json: []
				}
			]
		}
	};

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/membership',
					data
				});
			},
			{ data: membershipManageData }
		);

		// Ensure Program & Tiers tab is active
		const importStarterBtn = page.getByRole('button', { name: 'Import Starter Tiers' }).first();
		await importStarterBtn.waitFor({ state: 'visible' });

		// 1. Import Starter Tiers when tiers exist -> warning ConfirmDialog, Cancel-first focus, Escape restores focus
		await importStarterBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const importOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasTitle: text.includes('Import starter tiers?'),
				hasTierCount: text.includes('1 tier')
			};
		});
		assert.deepEqual(importOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasTierCount: true
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterImportEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Import Starter Tiers'
		);
		assert.equal(afterImportEscape, true, 'Escape must restore focus to Import Starter Tiers');
		assert.equal(await page.locator('[data-testid="manage-tier-row"]').count(), 1);

		// 2. Delete Tier -> danger ConfirmDialog showing tier name, Escape restores focus, Confirm stages removal and keeps focus on #membership-tiers-heading
		const deleteTierBtn = page.getByRole('button', { name: 'Delete Advocate Rider' });
		await deleteTierBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const deleteTierDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasTierName: text.includes('Advocate Rider'),
				hasSaveNote: text.includes('Save Program and Tiers')
			};
		});
		assert.deepEqual(deleteTierDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasTierName: true,
			hasSaveNote: true
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterTierEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.getAttribute('aria-label') === 'Delete Advocate Rider'
		);
		assert.equal(afterTierEscape, true, 'Escape must restore focus to Delete tier button');

		await deleteTierBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove tier' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await page.locator('[data-testid="manage-tier-row"]').count(), 0);
		const afterTierDeleteFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			activeId: document.activeElement?.id || ''
		}));
		assert.deepEqual(afterTierDeleteFocus, {
			connected: true,
			notBody: true,
			activeId: 'membership-tiers-heading'
		});

		// 3. Delete Custom Question -> danger ConfirmDialog showing question label, Escape restores focus, Confirm removes row and keeps focus on #custom-questions-heading
		const deleteQuestionBtn = page.getByRole('button', {
			name: 'Delete question Primary bike type'
		});
		await deleteQuestionBtn.waitFor({ state: 'visible' });
		await deleteQuestionBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const deleteQuestionDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasQuestionLabel: text.includes('Primary bike type'),
				hasSaveNote: text.includes('Save Program and Tiers')
			};
		});
		assert.deepEqual(deleteQuestionDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasQuestionLabel: true,
			hasSaveNote: true
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterQuestionEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.getAttribute('aria-label') === 'Delete question Primary bike type'
		);
		assert.equal(afterQuestionEscape, true, 'Escape must restore focus to Delete question button');

		await deleteQuestionBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove question' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await page.locator('[data-testid="manage-question-row"]').count(), 0);
		const afterQuestionDeleteFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			activeId: document.activeElement?.id || ''
		}));
		assert.deepEqual(afterQuestionDeleteFocus, {
			connected: true,
			notBody: true,
			activeId: 'custom-questions-heading'
		});
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.close();
	}
});

test('/groups/[slug]/manage/membership gates Reject and cancelled status behind ConfirmDialog with immediate active/past_due, busy blocking, error recovery, and heading focus', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	/** @param {import('playwright').Dialog} dialog */
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	/** @type {Array<{ review_notes: string | null }>} */
	const rejectRequests = [];
	/** @type {Array<{ status: string }>} */
	const statusRequests = [];
	let currentMemberStatus = 'active';
	let currentApplicationStatus = 'submitted';
	let failNextReject = false;
	let failNextStatus = false;
	/** @type {(() => void) | null} */
	let releaseRejectRequest = null;
	/** @type {Promise<void> | null} */
	let pendingRejectPromise = null;
	/** @type {(() => void) | null} */
	let releaseStatusRequest = null;
	/** @type {Promise<void> | null} */
	let pendingStatusPromise = null;

	const membershipOverviewData = {
		...GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA,
		initial_view: 'overview'
	};

	await page.route(
		'**/api/groups/tempe-bicycle-action-group/membership/applications/app-1/reject',
		/** @param {import('playwright').Route} route */
		async (route) => {
			const payload = route.request().postDataJSON() || {};
			rejectRequests.push({
				review_notes: typeof payload.review_notes === 'string' ? payload.review_notes : null
			});
			if (pendingRejectPromise) {
				await pendingRejectPromise;
			}
			if (failNextReject) {
				failNextReject = false;
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Reject service unavailable' })
				});
				return;
			}
			currentApplicationStatus = 'rejected';
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: { ok: true } })
			});
		}
	);

	await page.route(
		'**/api/groups/tempe-bicycle-action-group/membership/applications',
		/** @param {import('playwright').Route} route */
		async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: [
						{
							...GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA.applications[0],
							status: currentApplicationStatus
						}
					]
				})
			});
		}
	);

	await page.route(
		'**/api/groups/tempe-bicycle-action-group/membership/members/mem-1/status',
		/** @param {import('playwright').Route} route */
		async (route) => {
			const payload = route.request().postDataJSON() || {};
			const nextStatus = String(payload.status || '');
			statusRequests.push({ status: nextStatus });
			if (pendingStatusPromise) {
				await pendingStatusPromise;
			}
			if (failNextStatus) {
				failNextStatus = false;
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Status update failed' })
				});
				return;
			}
			currentMemberStatus = nextStatus;
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: { ok: true } })
			});
		}
	);

	await page.route(
		'**/api/groups/tempe-bicycle-action-group/membership/members?*',
		/** @param {import('playwright').Route} route */
		async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: [
						{
							...GROUP_MANAGE_MEMBERSHIP_FIXTURE_DATA.members[0],
							status: currentMemberStatus
						}
					]
				})
			});
		}
	);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/manage/membership',
					data
				});
			},
			{ data: membershipOverviewData }
		);

		// 1. Reject application -> preserves review notes, Cancel-first focus, Escape dismisses with 0 POSTs and restores focus
		const reviewNotesInput = page.locator('#review-notes-app-1');
		await reviewNotesInput.waitFor({ state: 'visible' });
		await reviewNotesInput.fill('Needs helmet policy confirmation');

		const rejectBtn = page
			.locator('[data-testid="membership-application-row"]')
			.getByRole('button', { name: 'Reject', exact: true });
		await rejectBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const rejectDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasTitle: text.includes('Reject membership application?'),
				hasApplicantName: text.includes('Pat Applicant'),
				hasTierName: text.includes('Supporter'),
				hasEmailWarning: text.includes('rejection email immediately')
			};
		});
		assert.deepEqual(rejectDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasApplicantName: true,
			hasTierName: true,
			hasEmailWarning: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.activeElement?.closest('dialog')
		);
		assert.equal(rejectRequests.length, 0, 'Escape must not send a reject POST');
		assert.equal(
			await reviewNotesInput.inputValue(),
			'Needs helmet policy confirmation',
			'Pending review notes must be preserved after Escape dismissal'
		);
		const afterRejectEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Reject'
		);
		assert.equal(afterRejectEscape, true, 'Escape must restore focus to Reject button');

		// 1b. Failed reject POST -> error banner shown, review notes preserved, focus returns to still-mounted Reject button
		failNextReject = true;
		await rejectBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Reject application' })
			.click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.activeElement?.closest('dialog')
		);
		assert.equal(rejectRequests.length, 1);
		assert.equal(rejectRequests[0].review_notes, 'Needs helmet policy confirmation');
		await page.getByText('Reject service unavailable').waitFor({ state: 'visible' });
		assert.equal(
			await reviewNotesInput.inputValue(),
			'Needs helmet policy confirmation',
			'Pending review notes must be preserved after failed reject POST'
		);
		const afterRejectErrorFocus = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'Reject'
		);
		assert.equal(
			afterRejectErrorFocus,
			true,
			'Failed reject POST must restore focus to the still-mounted Reject button'
		);

		// 1c. Successful reject POST -> busy state blocks Escape dismissal, then unmounts Reject button and focuses #membership-applications-heading
		pendingRejectPromise = new Promise((resolve) => {
			releaseRejectRequest = resolve;
		});
		await rejectBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Reject application' })
			.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const busyBtn = dialog?.querySelector('button[aria-busy="true"]');
			return Boolean(busyBtn && dialog?.textContent?.includes('Rejecting...'));
		});
		await page.keyboard.press('Escape');
		const stillOpenWhileRejecting = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const cancelBtn = Array.from(dialog?.querySelectorAll('button') || []).find(
				(button) => button.textContent?.trim() === 'Cancel'
			);
			return {
				dialogOpen: Boolean(dialog),
				cancelDisabled: cancelBtn instanceof HTMLButtonElement && cancelBtn.disabled
			};
		});
		assert.deepEqual(stillOpenWhileRejecting, {
			dialogOpen: true,
			cancelDisabled: true
		});

		releaseRejectRequest?.();
		pendingRejectPromise = null;
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.activeElement?.closest('dialog')
		);
		assert.equal(rejectRequests.length, 2);
		await rejectBtn.waitFor({ state: 'detached' });
		assert.equal(await rejectBtn.count(), 0, 'Reject button should unmount once rejected');
		const afterRejectSuccessFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			activeId: document.activeElement?.id || ''
		}));
		assert.deepEqual(afterRejectSuccessFocus, {
			connected: true,
			notBody: true,
			activeId: 'membership-applications-heading'
		});

		// 2. Member status changes: past_due and active execute immediately without ConfirmDialog
		const memberRowHeader = page.locator('.member-row-header', { hasText: 'Sam Cyclist' });
		await memberRowHeader.click();
		const pastDueBtn = page.locator('.status-actions button', { hasText: 'past_due' });
		await pastDueBtn.waitFor({ state: 'visible' });
		await pastDueBtn.click();
		await page.waitForFunction(() => !document.querySelector('.status-actions'));
		assert.equal(
			await page.locator('dialog.confirm-dialog[open]').count(),
			0,
			'past_due must not open ConfirmDialog'
		);
		assert.deepEqual(statusRequests, [{ status: 'past_due' }]);

		await memberRowHeader.click();
		const activeBtn = page.locator('.status-actions button', { hasText: 'active' });
		await activeBtn.waitFor({ state: 'visible' });
		await activeBtn.click();
		await page.waitForFunction(() => !document.querySelector('.status-actions'));
		assert.equal(
			await page.locator('dialog.confirm-dialog[open]').count(),
			0,
			'active must not open ConfirmDialog'
		);
		assert.deepEqual(statusRequests, [{ status: 'past_due' }, { status: 'active' }]);

		// 3. cancelled status -> ConfirmDialog with Cancel-first focus, Escape restores focus with 0 POSTs
		await memberRowHeader.click();
		const cancelledBtn = page.locator('.status-actions button', { hasText: 'cancelled' });
		await cancelledBtn.waitFor({ state: 'visible' });
		await cancelledBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const cancelDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep membership',
				hasTitle: text.includes('Cancel membership?'),
				hasMemberName: text.includes('Sam Cyclist'),
				hasTierName: text.includes('Supporter')
			};
		});
		assert.deepEqual(cancelDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasMemberName: true,
			hasTierName: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.activeElement?.closest('dialog')
		);
		assert.equal(statusRequests.length, 2, 'Escape must not send a cancelled status POST');
		const afterCancelEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'cancelled'
		);
		assert.equal(afterCancelEscape, true, 'Escape must restore focus to cancelled button');

		// 3b. Failed cancelled POST -> error banner shown, row stays expanded, focus returns to cancelled button
		failNextStatus = true;
		await cancelledBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Cancel membership' })
			.click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.activeElement?.closest('dialog')
		);
		assert.equal(statusRequests.length, 3);
		assert.equal(statusRequests[2].status, 'cancelled');
		await page.getByText('Status update failed').waitFor({ state: 'visible' });
		const afterCancelErrorFocus = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'cancelled'
		);
		assert.equal(
			afterCancelErrorFocus,
			true,
			'Failed cancelled POST must restore focus to the still-mounted cancelled button'
		);

		// 3c. Successful cancelled POST -> busy state blocks Escape dismissal, collapses row, focuses #member-roster-heading
		pendingStatusPromise = new Promise((resolve) => {
			releaseStatusRequest = resolve;
		});
		await cancelledBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Cancel membership' })
			.click();
		await page.waitForFunction(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const busyBtn = dialog?.querySelector('button[aria-busy="true"]');
			return Boolean(busyBtn && dialog?.textContent?.includes('Cancelling...'));
		});
		await page.keyboard.press('Escape');
		const stillOpenWhileCancelling = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const cancelBtn = Array.from(dialog?.querySelectorAll('button') || []).find(
				(button) => button.textContent?.trim() === 'Keep membership'
			);
			return {
				dialogOpen: Boolean(dialog),
				cancelDisabled: cancelBtn instanceof HTMLButtonElement && cancelBtn.disabled
			};
		});
		assert.deepEqual(stillOpenWhileCancelling, {
			dialogOpen: true,
			cancelDisabled: true
		});

		releaseStatusRequest?.();
		pendingStatusPromise = null;
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.activeElement?.closest('dialog')
		);
		assert.equal(statusRequests.length, 4);
		assert.equal(statusRequests[3].status, 'cancelled');
		await cancelledBtn.waitFor({ state: 'detached' });
		assert.equal(await cancelledBtn.count(), 0, 'Row should collapse once cancelled');
		const afterCancelSuccessFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			activeId: document.activeElement?.id || ''
		}));
		assert.deepEqual(afterCancelSuccessFocus, {
			connected: true,
			notBody: true,
			activeId: 'member-roster-heading'
		});
		assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.unroute('**/api/groups/tempe-bicycle-action-group/**').catch(() => {});
		await page.close();
	}
});

test('GroupAssetManager uses ConfirmDialog for list and lightbox asset deletion with Cancel-first focus, lightbox Escape preservation, and requestSubmit execution', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	const svgPhoto =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#0f172a"/></svg>'
		);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ componentProps }) => {
				/** @type {any} */ (window).__ASSET_DELETE_SUBMISSIONS = [];
				/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = async ({ action, formData }) => {
					/** @type {any} */ (window).__ASSET_DELETE_SUBMISSIONS.push({
						action,
						assetId: formData.get('asset_id')
					});
					return { type: 'success', status: 200, data: { success: 'Asset removed.' } };
				};
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-asset-manager',
					componentProps
				});
			},
			{
				componentProps: {
					slug: 'tempe-bicycle-action-group',
					initialTab: 'photos',
					buckets: [
						{
							slug: 'photos',
							label: 'Photos',
							asset_count: 1,
							assets: [
								{
									id: 'photo-1',
									bucket_slug: 'photos',
									title: 'Tempe Sunset Ride',
									description: 'Evening group rollout',
									isImage: true,
									href: svgPhoto
								}
							]
						},
						{ slug: 'links', label: 'Links', asset_count: 0, assets: [] },
						{ slug: 'files', label: 'Files', asset_count: 0, assets: [] }
					]
				}
			}
		);

		// 1. Asset list delete -> ConfirmDialog, Cancel-first focus, Escape restores focus, Confirm submits ?/deleteAsset
		const listDeleteBtn = page.getByRole('button', { name: 'Remove Tempe Sunset Ride' }).first();
		await listDeleteBtn.waitFor({ state: 'visible' });
		await listDeleteBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const listOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasTitle: text.includes('Remove asset?'),
				hasAssetTitle: text.includes('Tempe Sunset Ride')
			};
		});
		assert.deepEqual(listOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasAssetTitle: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterListEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.getAttribute('aria-label') === 'Remove Tempe Sunset Ride'
		);
		assert.equal(afterListEscape, true, 'Escape must restore focus to asset list delete button');
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__ASSET_DELETE_SUBMISSIONS.length),
			0
		);

		await listDeleteBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove asset' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const listSubmissions = await page.evaluate(
			() => /** @type {any} */ (window).__ASSET_DELETE_SUBMISSIONS
		);
		assert.deepEqual(listSubmissions, [{ action: '?/deleteAsset', assetId: 'photo-1' }]);

		// 2. Lightbox delete -> ConfirmDialog stacks over open lightbox, Escape keeps lightbox open and restores focus, Confirm submits and closes lightbox
		await page.getByRole('button', { name: 'Preview Tempe Sunset Ride' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog[aria-labelledby="asset-lightbox-title"][open]'))
		);
		const lightboxDeleteBtn = page.locator(
			'dialog[aria-labelledby="asset-lightbox-title"][open] button[aria-label="Remove Tempe Sunset Ride"]'
		);
		await lightboxDeleteBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const lightboxConfirmState = await page.evaluate(() => {
			const lightbox = document.querySelector(
				'dialog[aria-labelledby="asset-lightbox-title"][open]'
			);
			const confirmDialog = document.querySelector('dialog.confirm-dialog[open]');
			return {
				lightboxOpen: lightbox instanceof HTMLDialogElement && lightbox.open,
				confirmIsModal:
					confirmDialog instanceof HTMLDialogElement && confirmDialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel'
			};
		});
		assert.deepEqual(lightboxConfirmState, {
			lightboxOpen: true,
			confirmIsModal: true,
			activeIsCancel: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterLightboxEscape = await page.evaluate(() => {
			const lightbox = document.querySelector(
				'dialog[aria-labelledby="asset-lightbox-title"][open]'
			);
			return {
				lightboxStillOpen: lightbox instanceof HTMLDialogElement && lightbox.open,
				focusedLightboxDelete:
					document.activeElement instanceof HTMLButtonElement &&
					Boolean(lightbox?.contains(document.activeElement)) &&
					document.activeElement.getAttribute('aria-label') === 'Remove Tempe Sunset Ride'
			};
		});
		assert.deepEqual(afterLightboxEscape, {
			lightboxStillOpen: true,
			focusedLightboxDelete: true
		});

		await lightboxDeleteBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove asset' }).click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.querySelector('dialog[aria-labelledby="asset-lightbox-title"][open]')
		);
		const allSubmissions = await page.evaluate(
			() => /** @type {any} */ (window).__ASSET_DELETE_SUBMISSIONS
		);
		assert.deepEqual(allSubmissions, [
			{ action: '?/deleteAsset', assetId: 'photo-1' },
			{ action: '?/deleteAsset', assetId: 'photo-1' }
		]);
		assert.equal(nativeDialogs.length, 0, 'GroupAssetManager must not trigger native confirm()');
	} finally {
		await page.evaluate(() => {
			/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = null;
		});
		page.off('dialog', onNativeDialog);
		await page.close();
	}
});

test('GroupSocialManager uses ConfirmDialog for composer discard, AI caption overwrite, and AI reply overwrite with Cancel-first focus, Escape preservation, and zero native dialogs', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const slug = 'tempe-bicycle-action-group';
	const now = new Date();
	const tomorrowNoon = new Date(now.getTime() + 24 * 3600_000);
	const svgPoster =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#1e293b"/></svg>'
		);

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	try {
		await page.route(`**/api/groups/${slug}/social`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						group: {
							id: 'group-1',
							slug,
							name: 'Tempe Bicycle Action Group',
							city: 'Tempe',
							state_region: 'AZ',
							country: 'US'
						},
						accounts: [
							{
								id: 'conn-fb',
								platform: 'facebook',
								account_name: 'Tempe Bicycle Action Group',
								status: 'active',
								connected_at: now.toISOString()
							}
						],
						pending_connections: []
					}
				})
			});
		});

		await page.route(`**/api/groups/${slug}/social/posts*`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: [
						{
							id: 'post-scheduled-1',
							status: 'scheduled',
							post_target: 'page',
							platforms: ['facebook'],
							caption: 'Join our Tuesday evening social ride.',
							scheduled_for: tomorrowNoon.toISOString(),
							media: [{ url: svgPoster, file_name: 'ride.png', mime_type: 'image/png' }]
						}
					]
				})
			});
		});

		await page.route(`**/api/groups/${slug}/social/comments**`, async (route) => {
			if (route.request().url().includes('/ai-reply')) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: { reply: 'Meet at the Tempe Beach Park boat dock by 6:15 PM!' }
					})
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: [
						{
							id: 'comment-1',
							platform: 'facebook',
							author_name: 'East Valley Rider',
							body: 'Where is the meetup spot?',
							commented_at: new Date(now.getTime() - 3600_000).toISOString(),
							can_reply: true,
							post: { id: 'post-scheduled-1', origin: 'group_social_post', caption: 'Ride' },
							replies: []
						}
					],
					pagination: { total: 1, limit: 25, offset: 0, has_more: false }
				})
			});
		});

		await page.route(`**/api/groups/${slug}/social/library*`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [] })
			});
		});

		await page.route(`**/api/groups/${slug}/social/ai-caption`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						caption: 'AI-crafted sunset rollout caption for Tempe riders!',
						ai_prompt: 'sunset ride'
					}
				})
			});
		});

		await page.route('**/api/ai/generate-image', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					imageUrl: svgPoster,
					fileName: 'ai-poster.png',
					mimeType: 'image/png'
				})
			});
		});

		await page.goto(`${sharedHarness.origin}/groups/${slug}/manage/social`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));
		await page.evaluate(
			async ({ pathname, data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname, data });
			},
			{
				pathname: `/groups/${slug}/manage/social`,
				data: {
					group: { id: 'group-1', slug, name: 'Tempe Bicycle Action Group' },
					can_manage_social: true,
					is_claimed: true,
					session_user_id: 'owner-1'
				}
			}
		);

		// 1. Open composer, make it dirty, test AI caption overwrite ConfirmDialog (Escape keeps original, Confirm replaces)
		const newPostBtn = page.locator('button', { hasText: 'Schedule Content' }).first();
		await newPostBtn.waitFor({ state: 'visible' });
		await newPostBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.composer-dialog[open]'))
		);

		const captionTextarea = page.locator('dialog.composer-dialog[open] #composer-caption');
		await captionTextarea.fill('Original handcrafted caption.');

		// Open AI Draft panel
		await page.locator('dialog.composer-dialog summary', { hasText: 'Draft with AI' }).click();

		const aiPromptInput = page.locator('.ai-draft-panel__textarea');
		await aiPromptInput.waitFor({ state: 'visible' });
		await aiPromptInput.fill('Make it punchy for Tuesday riders');
		await page.locator('button.ai-draft-panel__send-btn').click();

		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const aiCaptionOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep current',
				hasTitle: text.includes('Replace current caption?'),
				hasSuggestion: text.includes('AI-crafted sunset rollout caption')
			};
		});
		assert.deepEqual(aiCaptionOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasSuggestion: true
		});

		// Escape preserves original caption and keeps composer open
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await captionTextarea.inputValue(), 'Original handcrafted caption.');
		assert.equal(
			await page.evaluate(() => Boolean(document.querySelector('dialog.composer-dialog[open]'))),
			true,
			'Composer dialog must stay open when AI caption overwrite is dismissed'
		);

		// Wait for image generation to settle, then trigger AI caption overwrite again and confirm
		await page.waitForFunction(
			() =>
				!document.querySelector(
					'dialog.composer-dialog[open] button[aria-label="Send message"] .animate-spin'
				)
		);
		await aiPromptInput.fill('Try another angle');
		await page.locator('dialog.composer-dialog[open] button[aria-label="Send message"]').click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Replace caption' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await captionTextarea.inputValue(),
			'AI-crafted sunset rollout caption for Tempe riders!'
		);

		// 2. Dirty composer close -> ConfirmDialog, Escape keeps composer open and restores focus, Confirm closes composer
		const closeComposerBtn = page.locator(
			'dialog.composer-dialog[open] button[aria-label="Close dialog"]'
		);
		await closeComposerBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const composerDiscardState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep editing',
				hasTitle: text.includes('Discard unsaved post changes?')
			};
		});
		assert.deepEqual(composerDiscardState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterDiscardEscape = await page.evaluate(() => ({
			composerStillOpen: Boolean(document.querySelector('dialog.composer-dialog[open]')),
			focusedCloseBtn:
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.getAttribute('aria-label') === 'Close dialog'
		}));
		assert.deepEqual(afterDiscardEscape, {
			composerStillOpen: true,
			focusedCloseBtn: true
		});

		await closeComposerBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Discard changes' })
			.click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				!document.querySelector('dialog.composer-dialog[open]')
		);

		// 3. Comments -> AI reply overwrite ConfirmDialog
		const replyToggleBtn = page.locator('button.comment-reply-trigger').first();
		await replyToggleBtn.waitFor({ state: 'visible' });
		await replyToggleBtn.click();

		const replyTextarea = page.locator('textarea.reply-textarea').first();
		await replyTextarea.waitFor({ state: 'visible' });
		await replyTextarea.fill('Manual reply draft.');

		const aiReplyBtn = page.locator('button.ai-reply-btn').first();
		await aiReplyBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const aiReplyOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep current',
				hasTitle: text.includes('Replace reply draft?'),
				hasSuggestion: text.includes('Tempe Beach Park boat dock')
			};
		});
		assert.deepEqual(aiReplyOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasSuggestion: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await replyTextarea.inputValue(), 'Manual reply draft.');
		const afterAiReplyEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.classList.contains('ai-reply-btn')
		);
		assert.equal(afterAiReplyEscape, true, 'Escape must restore focus to AI reply button');

		await aiReplyBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Replace reply' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(
			await replyTextarea.inputValue(),
			'Meet at the Tempe Beach Park boat dock by 6:15 PM!'
		);

		assert.equal(nativeDialogs.length, 0, 'GroupSocialManager must not trigger native confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.close();
	}
});

test('GroupNewsEditorForm uses ConfirmDialog for dirty draft reset with Cancel-first focus, Escape focus restoration, and zero native dialogs', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ componentProps }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-news-editor-form',
					componentProps
				});
			},
			{
				componentProps: {
					group: {
						id: 'group-1',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group'
					},
					values: { title: '', summary: '', bodyMarkdown: '' },
					isEditing: false,
					resetHref: '/groups/tempe-bicycle-action-group/manage/news'
				}
			}
		);

		const titleInput = page.locator('#update-title-input');
		await titleInput.waitFor({ state: 'visible' });
		await titleInput.fill('Spring Bike Month Kickoff');

		const resetLink = page.getByRole('link', { name: 'Reset', exact: true });
		await resetLink.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const resetOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep editing',
				hasTitle: text.includes('Discard unsaved update changes?')
			};
		});
		assert.deepEqual(resetOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await titleInput.inputValue(), 'Spring Bike Month Kickoff');
		const afterResetEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLAnchorElement &&
				document.activeElement.textContent?.trim() === 'Reset'
		);
		assert.equal(afterResetEscape, true, 'Escape must restore focus to Reset link');

		await resetLink.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Discard changes' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await titleInput.inputValue(), '');
		assert.equal(nativeDialogs.length, 0, 'GroupNewsEditorForm must not trigger native confirm()');
	} finally {
		page.off('dialog', onNativeDialog);
		await page.close();
	}
});

test('/groups/[slug]/manage/accounting and ReconciliationWorkspace use ConfirmDialog for dashboard void, ledger void (preserving formaction and reason), and new statement reset', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const slug = 'tempe-bicycle-action-group';
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	const accountingData = {
		group: { id: 'group-1', slug, name: 'Tempe Bicycle Action Group' },
		settings: { currency: 'usd', fiscal_year_start_month: 1 },
		accounts: [
			{
				id: 'acc-checking',
				code: '1000',
				name: 'Operating Checking',
				kind: 'asset',
				display_group: 'Cash',
				is_archived: false
			},
			{
				id: 'acc-events',
				code: '5100',
				name: 'Ride Supplies',
				kind: 'expense',
				display_group: 'Programs',
				is_archived: false
			}
		],
		entries: [
			{
				id: 'entry-1',
				entry_date: '2026-12-10',
				description: 'Bike Light Purchase',
				entry_type: 'expense',
				source: 'manual',
				status: 'posted',
				amount_cents: 4500,
				locked_at: null,
				lines: [
					{
						id: 'line-1',
						account_id: 'acc-events',
						debit_cents: 4500,
						credit_cents: 0,
						account: { id: 'acc-events', code: '5100', name: 'Ride Supplies' }
					},
					{
						id: 'line-2',
						account_id: 'acc-checking',
						debit_cents: 0,
						credit_cents: 4500,
						account: { id: 'acc-checking', code: '1000', name: 'Operating Checking' }
					}
				],
				receipts: []
			}
		],
		entries_total: 1,
		entries_page: 1,
		history_page_size: 25,
		reconciliations: [],
		reconciliation_feed_items: [],
		reconciliation_entries: [],
		reconciliation_statement_lines: [],
		reconciliation_matches: [],
		bank_feed_items: [],
		bank_connections: [],
		audit_events: [],
		audit_total: 0,
		audit_page: 1,
		audit_page_size: 20,
		summary: {
			cash_balance_cents: 125000,
			income_cents: 200000,
			expense_cents: 75000,
			net_cents: 125000
		}
	};

	try {
		await page.goto(`${sharedHarness.origin}/groups/${slug}/manage/accounting`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ pathname, data }) => {
				/** @type {any} */ (window).__VOID_SUBMISSIONS = [];
				/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = async ({ action, formData }) => {
					/** @type {any} */ (window).__VOID_SUBMISSIONS.push({
						action,
						entryId: formData.get('entryId'),
						reason: formData.get('reason')
					});
					return { type: 'success', status: 200, data: { success: 'Voided.' } };
				};
				await /** @type {any} */ (window).__mountRoute({ pathname, data });
			},
			{ pathname: `/groups/${slug}/manage/accounting`, data: accountingData }
		);

		// 1. Dashboard Recent Activity Void button -> ConfirmDialog, Cancel-first focus, Escape restores focus, Confirm submits ?/voidEntry
		const dashboardVoidBtn = page
			.locator('#accounting-recent-activity-card button[type="submit"]')
			.first();
		await dashboardVoidBtn.waitFor({ state: 'visible' });
		await dashboardVoidBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		const dashboardOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasTitle: text.includes('Void transaction?'),
				hasDescription: text.includes('Bike Light Purchase')
			};
		});
		assert.deepEqual(dashboardOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasDescription: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterDashboardEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				Boolean(document.activeElement.textContent?.includes('Bike Light Purchase'))
		);
		assert.equal(afterDashboardEscape, true, 'Escape must restore focus to dashboard Void button');
		assert.equal(
			await page.evaluate(() => /** @type {any} */ (window).__VOID_SUBMISSIONS.length),
			0
		);

		await dashboardVoidBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Void transaction' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterDashboardConfirm = await page.evaluate(
			() => /** @type {any} */ (window).__VOID_SUBMISSIONS
		);
		assert.deepEqual(afterDashboardConfirm, [
			{
				action: '?/voidEntry',
				entryId: 'entry-1',
				reason: 'Voided from dashboard'
			}
		]);

		// 2. Transaction Ledger tab -> Void button preserves formaction="?/voidEntry" and name="reason" value="Voided from transaction ledger"
		await page
			.getByRole('button', { name: /Transactions/i })
			.first()
			.click();
		const ledgerVoidBtn = page
			.locator('#accounting-ledger-entries button[formaction="?/voidEntry"]')
			.first();
		await ledgerVoidBtn.waitFor({ state: 'visible' });
		await ledgerVoidBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const afterLedgerEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.getAttribute('formaction') === '?/voidEntry'
		);
		assert.equal(afterLedgerEscape, true, 'Escape must restore focus to ledger Void button');

		await ledgerVoidBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Void transaction' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		const allVoidSubmissions = await page.evaluate(
			() => /** @type {any} */ (window).__VOID_SUBMISSIONS
		);
		assert.deepEqual(allVoidSubmissions, [
			{
				action: '?/voidEntry',
				entryId: 'entry-1',
				reason: 'Voided from dashboard'
			},
			{
				action: '?/voidEntry',
				entryId: 'entry-1',
				reason: 'Voided from transaction ledger'
			}
		]);

		// 3. Bank Feeds tab -> ReconciliationWorkspace New statement when dirty uses ConfirmDialog
		await page
			.getByRole('button', { name: /Bank Feeds/i })
			.first()
			.click();
		const newStatementBtn = page.getByRole('button', { name: 'New statement', exact: true });
		await newStatementBtn.waitFor({ state: 'visible' });

		// Dirty the reconciliation workspace by typing an ending balance
		const endingBalanceInput = page
			.locator('#reconciliation-workspace input[name="statementEndingBalance"]')
			.first();
		await endingBalanceInput.waitFor({ state: 'visible' });
		await endingBalanceInput.fill('1250.00');

		await newStatementBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		const reconcileOpenState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Keep editing',
				hasTitle: text.includes('Start a new statement?'),
				hasHistoryNote: text.includes('saved draft will remain available in history')
			};
		});
		assert.deepEqual(reconcileOpenState, {
			isModal: true,
			activeIsCancel: true,
			hasTitle: true,
			hasHistoryNote: true
		});

		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await endingBalanceInput.inputValue(), '1250.00');
		const afterReconcileEscape = await page.evaluate(
			() =>
				document.activeElement instanceof HTMLButtonElement &&
				document.activeElement.textContent?.trim() === 'New statement'
		);
		assert.equal(afterReconcileEscape, true, 'Escape must restore focus to New statement button');

		await newStatementBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page
			.locator('dialog.confirm-dialog[open] button', { hasText: 'Start new statement' })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(await endingBalanceInput.inputValue(), '');

		assert.equal(
			nativeDialogs.length,
			0,
			'Accounting and ReconciliationWorkspace must not trigger native confirm()'
		);
	} finally {
		await page.evaluate(() => {
			/** @type {any} */ (window).__ENHANCE_SUBMIT_HANDLER = null;
		});
		page.off('dialog', onNativeDialog);
		await page.close();
	}
});

test('/volunteer/[slug]/manage gates co-host and scheduled email deletion with ConfirmDialog, restores surviving focus, and shows visible deletion error toasts', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	/** @type {string[]} */
	const nativeDialogs = [];
	/** @param {import('playwright').Dialog} dialog */
	const onNativeDialog = async (dialog) => {
		nativeDialogs.push(dialog.message());
		await dialog.dismiss();
	};
	page.on('dialog', onNativeDialog);

	/** @type {Array<{ url: string; method: string; body: any }>} */
	const hostDeleteRequests = [];
	/** @type {Array<{ url: string; method: string }>} */
	const emailDeleteRequests = [];
	let failNextHostDelete = false;
	let failNextEmailDelete = false;
	const deleteGates = {
		/** @type {(() => void) | null} */
		releaseHost: null,
		/** @type {(() => void) | null} */
		releaseEmail: null
	};

	await page.route('**/api/v1/volunteer-event-hosts', async (route) => {
		const req = route.request();
		if (req.method() !== 'DELETE') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [] })
			});
			return;
		}
		const payload = req.postDataJSON();
		hostDeleteRequests.push({ url: req.url(), method: req.method(), body: payload });
		await new Promise((resolveDelay) => {
			deleteGates.releaseHost = () => resolveDelay(undefined);
		});
		if (failNextHostDelete) {
			failNextHostDelete = false;
			await route.fulfill({
				status: 500,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Database refused host removal' })
			});
			return;
		}
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});

	await page.route('**/api/v1/volunteer-event-emails/**', async (route) => {
		const req = route.request();
		if (req.method() !== 'DELETE') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: {} })
			});
			return;
		}
		emailDeleteRequests.push({ url: req.url(), method: req.method() });
		await new Promise((resolveDelay) => {
			deleteGates.releaseEmail = () => resolveDelay(undefined);
		});
		if (failNextEmailDelete) {
			failNextEmailDelete = false;
			await route.fulfill({
				status: 500,
				contentType: 'application/json',
				body: JSON.stringify({ error: 'Unable to delete scheduled email right now' })
			});
			return;
		}
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ ok: true })
		});
	});

	await page.route('**/api/v1/sms/preferences**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				enrolled: false,
				phone: '',
				categories: {},
				consentText: 'Receive organizer SMS updates.'
			})
		});
	});

	const managePageData = {
		user: { id: 'host-primary', email: 'lead@3fp.org' },
		event: {
			id: 'evt-manage-1',
			slug: 'spring-bike-valet',
			title: 'Spring Bike Valet',
			status: 'published',
			host_user_id: 'host-primary',
			event_start: '2026-06-15T15:00:00.000Z',
			event_end: '2026-06-15T19:00:00.000Z',
			timezone: 'America/Phoenix',
			location_name: 'Tempe Beach Park',
			contact_email: 'lead@3fp.org'
		},
		primaryHost: { user_id: 'host-primary', email: 'lead@3fp.org', full_name: 'Lead Organizer' },
		eventHosts: [{ user_id: 'host-co-1', email: 'cohost@3fp.org', full_name: 'Sam Co-Host' }],
		groupOwners: [],
		hostGroup: null,
		organizerEmail: 'lead@3fp.org',
		opportunities: [],
		signups: [],
		signupShifts: [],
		signupResponses: [],
		customQuestions: [],
		profiles: [],
		eventEmails: [
			{
				id: 'email-rem-1',
				event_id: 'evt-manage-1',
				email_type: 'reminder',
				subject: 'Reminder: Bring your helmet and water bottle',
				body: 'See you Saturday morning at Tempe Beach Park!',
				send_offset_minutes: 1440,
				require_confirmation: false,
				survey_url: '',
				last_sent_at: null
			}
		]
	};

	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/spring-bike-valet/manage',
					data,
					withToaster: true
				});
			},
			{ data: managePageData }
		);

		// ── 1. Co-host removal in EventHostManagement ────────────────────────────
		await page.getByRole('button', { name: /^Hosts$/i }).click();
		const removeHostBtn = page.getByRole('button', { name: /Remove.*cohost@3fp\.org/i });
		await removeHostBtn.waitFor({ state: 'visible' });

		// Click Remove -> ConfirmDialog opens with Cancel focused first and host email in details; no DELETE sent
		await removeHostBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(hostDeleteRequests.length, 0, 'Opening ConfirmDialog must not send DELETE');
		const hostDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasHostLabel: text.includes('cohost@3fp.org')
			};
		});
		assert.deepEqual(hostDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasHostLabel: true
		});

		// Cancel button dismisses without DELETE and restores focus to Remove button
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Cancel' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(hostDeleteRequests.length, 0, 'Cancel must not send DELETE');
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.includes('cohost@3fp.org')),
			true,
			'Cancel must restore focus to the co-host Remove button'
		);

		// Escape dismisses without DELETE and restores focus to Remove button
		await removeHostBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(hostDeleteRequests.length, 0, 'Escape must not send DELETE');
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.includes('cohost@3fp.org')),
			true,
			'Escape must restore focus to the co-host Remove button'
		);

		// Failed DELETE keeps host in list, blocks Escape while busy, shows error toast, and restores focus to Remove button
		failNextHostDelete = true;
		await removeHostBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove host' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open] button[aria-busy="true"]'))
		);
		await page.keyboard.press('Escape');
		assert.equal(
			await page.evaluate(() => Boolean(document.querySelector('dialog.confirm-dialog[open]'))),
			true,
			'Escape must be blocked while co-host deletion is in flight'
		);
		deleteGates.releaseHost?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(hostDeleteRequests.length, 1);
		assert.equal(
			await removeHostBtn.isVisible(),
			true,
			'Failed deletion must keep co-host in list'
		);
		await page.waitForFunction(() =>
			(document.getElementById('toast-root')?.textContent || '').includes(
				'Database refused host removal'
			)
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.includes('cohost@3fp.org')),
			true,
			'Failed co-host deletion must restore focus to the Remove button'
		);

		// Successful DELETE removes host and moves focus to surviving Event Hosts heading
		await removeHostBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove host' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open] button[aria-busy="true"]'))
		);
		deleteGates.releaseHost?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(hostDeleteRequests.length, 2);
		assert.equal(await removeHostBtn.count(), 0, 'Confirmed deletion must remove co-host row');
		const hostAfterDeleteFocus = await page.evaluate(() => ({
			connected: Boolean(document.activeElement?.isConnected),
			notBody: document.activeElement !== document.body,
			tagName: document.activeElement?.tagName || '',
			text: document.activeElement?.textContent?.trim() || ''
		}));
		assert.deepEqual(hostAfterDeleteFocus, {
			connected: true,
			notBody: true,
			tagName: 'H2',
			text: 'Event Hosts'
		});

		// ── 2. Scheduled email removal in Communications ─────────────────────────
		await page.getByRole('button', { name: /Communications/i }).click();
		const emailCard = page.locator('#email-card-email-rem-1');
		await emailCard.waitFor({ state: 'visible' });
		const removeEmailBtn = emailCard.getByRole('button', { name: /^Remove$/i });

		// Click Remove -> ConfirmDialog opens with Cancel focused first, type, and subject; no DELETE sent
		await removeEmailBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		assert.equal(emailDeleteRequests.length, 0, 'Opening ConfirmDialog must not send DELETE');
		const emailDialogState = await page.evaluate(() => {
			const dialog = document.querySelector('dialog.confirm-dialog[open]');
			const text = dialog?.textContent || '';
			return {
				isModal: dialog instanceof HTMLDialogElement && dialog.matches(':modal'),
				activeIsCancel:
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.textContent?.trim() === 'Cancel',
				hasType: text.includes('Reminder'),
				hasSubject: text.includes('Reminder: Bring your helmet and water bottle')
			};
		});
		assert.deepEqual(emailDialogState, {
			isModal: true,
			activeIsCancel: true,
			hasType: true,
			hasSubject: true
		});

		// Cancel dismisses without DELETE and restores focus to Remove button
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Cancel' }).click();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(emailDeleteRequests.length, 0, 'Cancel must not send email DELETE');
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.closest('#email-card-email-rem-1') !== null &&
					document.activeElement.textContent?.trim() === 'Remove'
			),
			true,
			'Cancel must restore focus to the scheduled email Remove button'
		);

		// Escape dismisses without DELETE and restores focus to Remove button
		await removeEmailBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.keyboard.press('Escape');
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(emailDeleteRequests.length, 0, 'Escape must not send email DELETE');
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.closest('#email-card-email-rem-1') !== null &&
					document.activeElement.textContent?.trim() === 'Remove'
			),
			true,
			'Escape must restore focus to the scheduled email Remove button'
		);

		// Failed DELETE keeps email card, blocks Escape while busy, shows visible error toast, and restores focus to Remove button
		failNextEmailDelete = true;
		await removeEmailBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove email' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open] button[aria-busy="true"]'))
		);
		await page.keyboard.press('Escape');
		assert.equal(
			await page.evaluate(() => Boolean(document.querySelector('dialog.confirm-dialog[open]'))),
			true,
			'Escape must be blocked while scheduled email deletion is in flight'
		);
		deleteGates.releaseEmail?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(emailDeleteRequests.length, 1);
		assert.equal(await emailCard.isVisible(), true, 'Failed deletion must keep email card in list');
		await page.waitForFunction(() =>
			(document.getElementById('toast-root')?.textContent || '').includes(
				'Error removing scheduled email'
			)
		);
		assert.equal(
			await page.evaluate(
				() =>
					document.activeElement instanceof HTMLButtonElement &&
					document.activeElement.closest('#email-card-email-rem-1') !== null &&
					document.activeElement.textContent?.trim() === 'Remove'
			),
			true,
			'Failed scheduled email deletion must restore focus to the Remove button'
		);

		// Successful DELETE removes email card, shows success toast, and focuses surviving control in #section-communications
		await removeEmailBtn.click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open]'))
		);
		await page.locator('dialog.confirm-dialog[open] button', { hasText: 'Remove email' }).click();
		await page.waitForFunction(() =>
			Boolean(document.querySelector('dialog.confirm-dialog[open] button[aria-busy="true"]'))
		);
		deleteGates.releaseEmail?.();
		await page.waitForFunction(() => !document.querySelector('dialog.confirm-dialog[open]'));
		assert.equal(emailDeleteRequests.length, 2);
		assert.equal(await emailCard.count(), 0, 'Confirmed deletion must remove scheduled email card');
		await page.waitForFunction(() =>
			(document.getElementById('toast-root')?.textContent || '').includes(
				'Scheduled email removed.'
			)
		);
		const emailAfterDeleteFocus = await page.evaluate(() => {
			const active = document.activeElement;
			const section = document.getElementById('section-communications');
			return {
				connected: Boolean(active?.isConnected),
				notBody: active !== document.body,
				insideSection: Boolean(active && section && section.contains(active)),
				text: active?.textContent?.trim() || ''
			};
		});
		assert.deepEqual(emailAfterDeleteFocus, {
			connected: true,
			notBody: true,
			insideSection: true,
			text: 'Add email'
		});

		assert.equal(
			nativeDialogs.length,
			0,
			'/volunteer/[slug]/manage must not trigger native confirm()'
		);
	} finally {
		page.off('dialog', onNativeDialog);
		await page.close();
	}
});
