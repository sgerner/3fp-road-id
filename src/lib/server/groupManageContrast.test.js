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
import { buildDefaultGroupSiteConfig } from '../microsites/config.js';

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
 *   tag: string,
 *   id: string,
 *   text: string,
 *   color: string,
 *   backgroundColor: string,
 *   contrastRatio: number
 * }} ContrastEntry
 */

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
 * Measure effective contrast ratio for all visible elements matching a selector.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @returns {Promise<ContrastEntry[]>}
 */
async function auditElements(page, selector) {
	return page.evaluate((sel) => {
		const canvas = document.createElement('canvas');
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext('2d', { willReadFrequently: true });
		if (!ctx) throw new Error('Could not acquire 2d canvas context');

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
		 * @param {[number, number, number, number]} fg
		 * @param {[number, number, number, number]} bg
		 * @returns {[number, number, number, number]}
		 */
		const compositeOver = (fg, bg) => {
			const a = fg[3];
			return [
				fg[0] * a + bg[0] * (1 - a),
				fg[1] * a + bg[1] * (1 - a),
				fg[2] * a + bg[2] * (1 - a),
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

		/** @param {Element} el */
		const effectiveBackgroundRgba = (el) => {
			/** @type {[number, number, number, number][]} */
			const layers = [];
			/** @type {Element | null} */
			let current = el;
			while (current) {
				const bg = getComputedStyle(current).backgroundColor;
				if (bg && bg !== 'transparent') {
					const rgba = toRgba(bg);
					if (rgba[3] > 0.01) {
						layers.push(rgba);
						if (rgba[3] >= 0.99) break;
					}
				}
				current = current.parentElement;
			}
			const rootBg = toRgba(getComputedStyle(document.documentElement).backgroundColor);
			/** @type {[number, number, number, number]} */
			let result = rootBg[3] > 0.01 ? [rootBg[0], rootBg[1], rootBg[2], 1] : [255, 255, 255, 1];
			for (let i = layers.length - 1; i >= 0; i -= 1) {
				result = compositeOver(layers[i], result);
			}
			return result;
		};

		/** @param {Element} el */
		const effectiveOpacity = (el) => {
			let opacity = 1;
			/** @type {Element | null} */
			let current = el;
			while (current) {
				const op = Number.parseFloat(getComputedStyle(current).opacity);
				if (Number.isFinite(op)) opacity *= op;
				current = current.parentElement;
			}
			return opacity;
		};

		/** @param {Element} el */
		const isVisible = (el) => {
			const style = getComputedStyle(el);
			if (style.display === 'none' || style.visibility === 'hidden') return false;
			const rect = el.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		};

		/** @type {ContrastEntry[]} */
		const results = [];
		for (const el of Array.from(document.querySelectorAll(sel))) {
			if (!isVisible(el)) continue;
			const tag = el.tagName.toLowerCase();
			if (
				tag === 'input' &&
				['hidden', 'color', 'checkbox', 'radio', 'file'].includes(
					/** @type {HTMLInputElement} */ (el).type
				)
			) {
				continue;
			}
			const color = getComputedStyle(el).color;
			const bgRgba = effectiveBackgroundRgba(el);
			const backgroundColor = `rgb(${Math.round(bgRgba[0])}, ${Math.round(bgRgba[1])}, ${Math.round(bgRgba[2])})`;
			const rawFg = toRgba(color);
			const isDisabled = el.matches(':disabled');
			const op = isDisabled ? 1 : effectiveOpacity(el);
			const blendedFg = compositeOver([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * op], bgRgba);
			results.push({
				selector: sel,
				tag,
				id: el.id || '',
				text: (
					(tag === 'input' || tag === 'textarea'
						? /** @type {HTMLInputElement | HTMLTextAreaElement} */ (el).value ||
							/** @type {HTMLInputElement | HTMLTextAreaElement} */ (el).placeholder
						: el.textContent) || ''
				)
					.trim()
					.slice(0, 80),
				color,
				backgroundColor,
				contrastRatio: contrastRatio(blendedFg, bgRgba)
			});
		}
		return results;
	}, selector);
}

function buildGroupFixture() {
	return {
		id: 'group-tempe-1',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Advocating for safe, everyday cycling in Tempe.',
		description: 'Community rides, street safety campaigns, and bike valet across Tempe.',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		zip_code: '85281',
		specific_meeting_point_address: 'Tempe Beach Park, 80 W Rio Salado Pkwy',
		service_area_description: 'Tempe and East Valley',
		website_url: 'https://biketempe.org',
		public_contact_email: 'hello@biketempe.org',
		public_phone_number: '480-555-0148',
		preferred_contact_method_instructions: 'Email or join a Tuesday ride.',
		how_to_join_instructions: 'Roll up to any monthly social ride.',
		membership_info: 'Annual supporter memberships sustain bike valet.',
		activity_frequency: 'Weekly',
		typical_activity_day_time: 'Tuesdays at 6:30 PM',
		preferred_cta_kind: 'auto',
		preferred_cta_label: 'Join Ride',
		preferred_cta_url: 'https://biketempe.org/join',
		logo_url: '',
		cover_photo_url: '',
		social_links: {},
		is_published: true
	};
}

function buildManageLayoutData(group) {
	return {
		group,
		is_owner: true,
		is_admin: true,
		can_edit: true,
		can_manage_group: true,
		can_manage_social: false,
		sponsorship_requests: [],
		asset_summary: { assets: 3 }
	};
}

function buildPresencePageData(group, initialView = 'profile') {
	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const siteConfig = {
		...defaultSiteConfig,
		microsite_notice: 'Spring bike valet volunteers needed!',
		microsite_notice_href: 'https://biketempe.org/volunteer',
		new_rider_note: 'Helmets and front/rear lights are recommended.',
		footer_blurb: 'Built by local volunteers advocating for safer streets.',
		faq_items: [
			{
				question: 'Are rides no-drop?',
				answer: 'Yes, every social ride has a sweep and welcomes all paces.'
			}
		]
	};

	return {
		...buildManageLayoutData(group),
		siteDomains: [],
		siteDomainOrders: [],
		domainReturn: null,
		customDomainIngressEnabled: false,
		group_types: [{ id: 1, name: 'Advocacy' }],
		audience_focuses: [{ id: 1, name: 'Commuters' }],
		riding_disciplines: [{ id: 1, name: 'Urban' }],
		skill_levels: [{ id: 1, name: 'All levels' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1],
			riding_discipline_ids: [1],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'owner@biketempe.org' }],
		pendingOwnerInvites: [],
		ownerInviteTtlMinutes: 60,
		donation_account: {
			id: 'don-1',
			stripe_account_id: 'acct_1234567890',
			stripe_account_email: 'treasurer@biketempe.org',
			charges_enabled: true,
			payouts_enabled: true,
			connected_at: '2026-01-15T12:00:00Z'
		},
		membership_billing_guard: {
			active_paid_tier_count: 2,
			active_subscription_count: 14,
			past_due_count: 1,
			manage_url: '/groups/tempe-bicycle-action-group/manage/membership?view=program'
		},
		stripe_status: 'connected',
		stripe_reason: '',
		current_user_id: 'owner-1',
		current_profile: { user_id: 'owner-1', email: 'owner@biketempe.org', admin: true },
		micrositeSlug: group.microsite_slug,
		availableGroups: [
			{
				id: group.id,
				slug: group.slug,
				name: group.name,
				city: group.city,
				state_region: group.state_region
			}
		],
		groupTypeNames: ['Advocacy'],
		recommendedSiteTemplateId: 'advocacy',
		siteConfig,
		defaultSiteConfig,
		previewPath: '/biketempe',
		directoryPreviewPath: `/groups/${group.slug}`,
		liveUrl: 'https://3fp.org/biketempe',
		directoryUrl: `https://3fp.org/groups/${group.slug}`,
		initialView,
		saved: '',
		republished: '',
		generated: '',
		reset: ''
	};
}

function buildMembershipPageData(group, initialView = 'members') {
	return {
		...buildManageLayoutData(group),
		slug: group.slug,
		initial_view: initialView,
		owner_payment_emails_enabled: true,
		stripe_status: '',
		stripe_reason: '',
		program_data: {
			group,
			owner_payment_emails_enabled: true,
			stripe_connection: {
				connected: false,
				charges_enabled: false,
				payouts_enabled: false,
				stripe_account_id: null,
				stripe_account_email: null
			},
			program: {
				enabled: true,
				access_mode: 'approval',
				cta_label: 'Join Club',
				contribution_mode: 'paid',
				default_tier_id: null,
				policy_markdown: 'By joining, you agree to ride safely and follow group guidelines.',
				policy_version: 1
			},
			tiers: [
				{
					id: 'draft-tier-1',
					name: 'Annual Supporter',
					description: 'Supports bike valet and advocacy.',
					monthly_amount_cents: 1000,
					annual_amount_cents: 10000,
					allow_custom_amount: false,
					min_amount_cents: null,
					is_active: true,
					is_default: false,
					sort_order: 0
				}
			],
			form_fields: [
				{
					id: 'field-1',
					field_type: 'text',
					label: 'Emergency contact',
					help_text: 'Name and phone number',
					required: true,
					active: true,
					sort_order: 0,
					options_json: []
				}
			]
		},
		members: [
			{
				id: 'member-1',
				status: 'active',
				source: 'online',
				profile: {
					full_name: 'Jordan Rivera',
					email: 'jordan@biketempe.org',
					phone: '480-555-0111'
				},
				tier: { id: 'tier-supporter', name: 'Annual Supporter' }
			},
			{
				id: 'member-2',
				status: 'past_due',
				source: 'manual',
				profile: {
					full_name: 'Casey Morales',
					email: 'casey@biketempe.org'
				},
				tier: { id: 'tier-supporter', name: 'Annual Supporter' }
			}
		],
		applications: [
			{
				id: 'app-1',
				status: 'submitted',
				submitted_at: '2026-03-10T18:00:00Z',
				policy_version_accepted: 1,
				applicant_profile: {
					full_name: 'Taylor Chen',
					email: 'taylor@biketempe.org'
				},
				selected_tier: { id: 'tier-supporter', name: 'Annual Supporter' },
				answers: []
			}
		]
	};
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'group-manage-contrast-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/groups/tempe-bicycle-action-group/manage');
				},
				get params() {
					return globalThis.__PAGE_PARAMS || { slug: 'tempe-bicycle-action-group' };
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
		'virtual:group-manage-contrast-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import GroupManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
			import GroupManageOverviewPage from '/src/routes/groups/[slug]/manage/+page.svelte';
			import MembershipStudioPage from '/src/routes/groups/[slug]/manage/membership/+page.svelte';
			import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
			import GroupStripePaymentCard from '/src/lib/components/groups/GroupStripePaymentCard.svelte';

			let activeInstance = null;

			async function mountInsideManageLayouts({ pathname, layoutData, mountLeaf }) {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = layoutData;
				globalThis.__PAGE_PARAMS = { slug: layoutData.group?.slug || 'tempe-bicycle-action-group' };

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-manage-leaf></div>',
					setup(target) {
						const leaf = mountLeaf(target);
						return () => unmount(leaf);
					}
				}));

				const manageSnippet = createRawSnippet(() => ({
					render: () => '<div data-manage-slot></div>',
					setup(target) {
						const manage = mount(GroupManageLayout, {
							target,
							props: { data: layoutData, children: pageSnippet }
						});
						return () => unmount(manage);
					}
				}));

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: { id: 'owner-1', email: 'owner@biketempe.org' },
								userProfile: { user_id: 'owner-1', email: 'owner@biketempe.org', admin: true },
								ownedGroups: [layoutData.group],
								claimedCodes: [],
								isMicrosite: false,
								turnstileEnabled: false
							},
							children: manageSnippet
						}
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			}

			globalThis.__mountOverview = async ({ pathname, data }) => {
				await mountInsideManageLayouts({
					pathname,
					layoutData: data,
					mountLeaf: (target) => mount(GroupManageOverviewPage, { target, props: { data } })
				});
			};

			globalThis.__mountPresence = async ({ pathname, data }) => {
				await mountInsideManageLayouts({
					pathname,
					layoutData: data,
					mountLeaf: (target) => mount(PresenceStudioPage, { target, props: { data, form: null } })
				});
			};

			globalThis.__mountMembership = async ({ pathname, data }) => {
				await mountInsideManageLayouts({
					pathname,
					layoutData: data,
					mountLeaf: (target) => mount(MembershipStudioPage, { target, props: { data } })
				});
			};

			globalThis.__mountStripeCard = async ({ pathname, layoutData, cardProps }) => {
				await mountInsideManageLayouts({
					pathname,
					layoutData,
					mountLeaf: (target) => {
						const wrapper = document.createElement('section');
						wrapper.className = 'border-surface-700 bg-surface-900 border p-5';
						wrapper.setAttribute('data-testid', 'stripe-card-dark-wrapper');
						target.appendChild(wrapper);
						return mount(GroupStripePaymentCard, { target: wrapper, props: cardProps });
					}
				});
			};

			window.__GROUP_MANAGE_CONTRAST_READY = true;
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
				name: 'group-manage-contrast-virtuals',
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
				input: 'virtual:group-manage-contrast-harness',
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
	<style>
		*, *::before, *::after {
			transition: none !important;
			animation: none !important;
		}
	</style>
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

test('group management overview profile reminder banner keeps >=4.5:1 contrast in dark, light, and hover states', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const group = buildGroupFixture();
	const layoutData = buildManageLayoutData(group);
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/groups/${group.slug}/manage`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__GROUP_MANAGE_CONTRAST_READY)
		);
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountOverview(payload);
			},
			{ pathname: `/groups/${group.slug}/manage`, data: layoutData }
		);

		const bannerSelector = `.manage-overview > a[href="/groups/${group.slug}/manage/presence"] span`;

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';
			const entries = await auditElements(page, bannerSelector);
			assert.equal(entries.length, 2, `expected 2 reminder banner spans in ${mode} mode`);
			for (const entry of entries) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected overview reminder "${entry.text}" contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}

			// Verify hover contrast (hover:bg-warning-500 hover:text-surface-950)
			const bannerLink = page.locator(
				`.manage-overview > a[href="/groups/${group.slug}/manage/presence"]`
			);
			await bannerLink.hover();
			const hoverEntries = await auditElements(page, bannerSelector);
			assert.equal(hoverEntries.length, 2, `expected 2 hovered banner spans in ${mode} mode`);
			for (const entry of hoverEntries) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected hovered overview reminder "${entry.text}" contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}
			await page.mouse.move(0, 0);
		}
	} finally {
		await context.close();
	}
});

test('GroupStripePaymentCard headings, status copy, alerts, and banners keep >=4.5:1 contrast in dark and light modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const group = buildGroupFixture();
	const layoutData = buildManageLayoutData(group);
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/groups/${group.slug}/manage/membership`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__GROUP_MANAGE_CONTRAST_READY)
		);

		// Connected state with active billing + disconnect guard + error banner
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountStripeCard(payload);
			},
			{
				pathname: `/groups/${group.slug}/manage/membership`,
				layoutData,
				cardProps: {
					slug: group.slug,
					stripeConnection: {
						connected: true,
						stripe_account_id: 'acct_1234567890',
						stripe_account_email: 'treasurer@biketempe.org',
						charges_enabled: true
					},
					billingGuard: {
						active_paid_tier_count: 2,
						active_subscription_count: 14,
						past_due_count: 1,
						manage_url: `/groups/${group.slug}/manage/membership?view=program`
					},
					stripeStatus: 'error',
					stripeReason: 'active_membership_billing'
				}
			}
		);

		// Trigger disconnect guard alert (bg-surface-950)
		await page.getByRole('button', { name: 'Disconnect' }).click();
		await page
			.locator('[data-testid="stripe-disconnect-guard-alert"]')
			.waitFor({ state: 'visible' });

		const selectors = [
			'[data-testid="group-stripe-payment-card"] h2',
			'[data-testid="group-stripe-payment-card"] > div > p',
			'[data-testid="group-stripe-payment-card"] .bg-surface-900 span',
			'[data-testid="group-stripe-payment-card"] .bg-surface-900 .text-xs',
			'[data-testid="stripe-disconnect-guard-alert"] p',
			'[data-testid="stripe-disconnect-guard-alert"] a',
			'[data-testid="group-stripe-payment-card"] [role="alert"]'
		];

		// Verify role="alert" is scoped to the warning text and excludes the recovery link
		const guardBanner = page.locator('[data-testid="stripe-disconnect-guard-alert"]');
		assert.equal(
			await guardBanner.getAttribute('role'),
			null,
			'expected outer stripe-disconnect-guard-alert container not to carry role="alert"'
		);
		assert.equal(
			await guardBanner.locator('[role="alert"]').count(),
			1,
			'expected inner role="alert" wrapper for warning text'
		);
		assert.equal(
			await guardBanner.locator('[role="alert"] a').count(),
			0,
			'expected recovery link to sit outside role="alert"'
		);
		const recoveryLink = page.locator('[data-testid="stripe-disconnect-guard-alert"] a');
		assert.equal(
			await recoveryLink.count(),
			1,
			'expected visible recovery link inside stripe-disconnect-guard-alert'
		);

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';
			for (const selector of selectors) {
				const entries = await auditElements(page, selector);
				assert.ok(entries.length > 0, `expected visible elements for ${selector} in ${mode} mode`);
				for (const entry of entries) {
					assert.ok(
						entry.contrastRatio >= 4.5,
						`expected Stripe card "${entry.text}" (${selector}) contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
					);
				}
			}

			// Also guard any dark-alert .anchor elements against light-mode contrast regressions
			const darkAlertAnchors = await auditElements(
				page,
				'[data-testid="group-stripe-payment-card"] .bg-surface-950 .anchor, [data-testid="stripe-disconnect-guard-alert"] .anchor'
			);
			for (const entry of darkAlertAnchors) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected dark alert anchor "${entry.text}" contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}

			// Verify recovery link hover contrast in both themes
			await recoveryLink.hover();
			const hoveredLinkEntries = await auditElements(
				page,
				'[data-testid="stripe-disconnect-guard-alert"] a'
			);
			assert.equal(
				hoveredLinkEntries.length,
				1,
				`expected 1 hovered recovery link in ${mode} mode`
			);
			assert.ok(
				hoveredLinkEntries[0].contrastRatio >= 4.5,
				`expected hovered recovery link "${hoveredLinkEntries[0].text}" contrast >= 4.5 in ${mode} mode, got ${hoveredLinkEntries[0].contrastRatio.toFixed(2)} (${hoveredLinkEntries[0].color} on ${hoveredLinkEntries[0].backgroundColor})`
			);
			await page.mouse.move(0, 0);
		}

		// Disconnected state + connected success banner
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountStripeCard(payload);
			},
			{
				pathname: `/groups/${group.slug}/manage/membership`,
				layoutData,
				cardProps: {
					slug: group.slug,
					stripeConnection: null,
					billingGuard: null,
					stripeStatus: 'connected',
					stripeReason: ''
				}
			}
		);

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';
			const disconnectedEntries = await auditElements(
				page,
				'[data-testid="group-stripe-payment-card"] .bg-surface-900 .text-xs, [data-testid="group-stripe-payment-card"] .bg-surface-900 .text-success-400'
			);
			assert.ok(
				disconnectedEntries.length >= 2,
				`expected disconnected copy and success banner in ${mode} mode`
			);
			for (const entry of disconnectedEntries) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected Stripe disconnected/success copy "${entry.text}" contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}
		}
	} finally {
		await context.close();
	}
});

test('Presence Studio headings and dark form controls keep >=4.5:1 contrast across views in dark and light modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const group = buildGroupFixture();
	const viewsToAudit = ['profile', 'builder', 'quick', 'navigation', 'appearance', 'rides', 'more'];
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/groups/${group.slug}/manage/presence`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__GROUP_MANAGE_CONTRAST_READY)
		);

		let totalHeadingsAudited = 0;
		let totalControlsAudited = 0;

		for (const view of viewsToAudit) {
			const presenceData = buildPresencePageData(group, view);
			await page.evaluate(
				async (payload) => {
					await /** @type {any} */ (window).__mountPresence(payload);
				},
				{ pathname: `/groups/${group.slug}/manage/presence?view=${view}`, data: presenceData }
			);

			for (const isDark of [true, false]) {
				await setColorMode(page, isDark);
				const mode = isDark ? 'dark' : 'light';

				const headings = await auditElements(
					page,
					'.manage-page-content header h2, .manage-page-content h3, .manage-page-content h4'
				);
				assert.ok(
					headings.length > 0,
					`expected headings in Presence Studio view="${view}" (${mode} mode)`
				);
				if (!isDark) totalHeadingsAudited += headings.length;

				for (const heading of headings) {
					assert.ok(
						heading.contrastRatio >= 4.5,
						`expected Presence Studio [${view}] ${heading.tag} "${heading.text}" contrast >= 4.5 in ${mode} mode, got ${heading.contrastRatio.toFixed(2)} (${heading.color} on ${heading.backgroundColor})`
					);
				}

				// Studio header eyebrow & subtitle inside ManageCardHeader
				const headerCopy = await auditElements(page, '.manage-page-content > div > header p');
				for (const copy of headerCopy) {
					assert.ok(
						copy.contrastRatio >= 4.5,
						`expected Presence Studio [${view}] header copy "${copy.text}" contrast >= 4.5 in ${mode} mode, got ${copy.contrastRatio.toFixed(2)} (${copy.color} on ${copy.backgroundColor})`
					);
				}

				const controls = await auditElements(
					page,
					'.manage-page-content input.bg-surface-950, .manage-page-content textarea.bg-surface-950, .manage-page-content select.bg-surface-950, .manage-page-content input.bg-surface-900, .manage-page-content textarea.bg-surface-900, .manage-page-content select.bg-surface-900'
				);
				if (!isDark) totalControlsAudited += controls.length;

				for (const control of controls) {
					assert.ok(
						control.contrastRatio >= 4.5,
						`expected Presence Studio [${view}] ${control.tag}#${control.id} contrast >= 4.5 in ${mode} mode, got ${control.contrastRatio.toFixed(2)} (${control.color} on ${control.backgroundColor})`
					);
				}
			}
		}

		assert.ok(
			totalHeadingsAudited >= 20,
			`expected at least 20 Presence Studio headings audited across views, got ${totalHeadingsAudited}`
		);
		assert.ok(
			totalControlsAudited >= 40,
			`expected at least 40 Presence Studio dark form controls audited across views, got ${totalControlsAudited}`
		);
	} finally {
		await context.close();
	}
});

test('dark-panel outlined buttons and links keep >=4.5:1 contrast in dark, light, and hover states', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const group = buildGroupFixture();
	const layoutData = buildManageLayoutData(group);
	const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
	const page = await context.newPage();

	/**
	 * Assert >= 4.5:1 contrast in resting and hover states for both dark and light modes.
	 *
	 * @param {string} selector
	 * @param {string} label
	 * @param {{ expectedCount?: number, minCount?: number }} [options]
	 */
	async function assertOutlinedControlContrast(selector, label, options = {}) {
		const expectedCount = options.expectedCount;
		const minCount = options.minCount ?? 1;

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			const restingEntries = await auditElements(page, selector);
			if (expectedCount !== undefined) {
				assert.equal(
					restingEntries.length,
					expectedCount,
					`expected ${expectedCount} "${label}" control(s) in ${mode} mode, found ${restingEntries.length}`
				);
			} else {
				assert.ok(
					restingEntries.length >= minCount,
					`expected at least ${minCount} "${label}" control(s) in ${mode} mode, found ${restingEntries.length}`
				);
			}

			for (const entry of restingEntries) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected "${label}" resting contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}

			const target = page.locator(selector).first();
			await target.scrollIntoViewIfNeeded();
			await target.hover();
			const hoveredEntries = await auditElements(page, selector);
			assert.ok(hoveredEntries.length >= 1, `expected hovered "${label}" control in ${mode} mode`);
			const hovered = hoveredEntries[0];
			assert.ok(
				hovered.contrastRatio >= 4.5,
				`expected "${label}" hover contrast >= 4.5 in ${mode} mode, got ${hovered.contrastRatio.toFixed(2)} (${hovered.color} on ${hovered.backgroundColor})`
			);
			await page.mouse.move(0, 0);
		}
	}

	try {
		// 1-2. Group management layout header "Directory Page" link and overview "Contact" link
		await page.goto(`${sharedHarness.origin}/groups/${group.slug}/manage`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__GROUP_MANAGE_CONTRAST_READY)
		);
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountOverview(payload);
			},
			{ pathname: `/groups/${group.slug}/manage`, data: layoutData }
		);

		await assertOutlinedControlContrast(
			`section.bg-surface-900 a[href="/groups/${group.slug}"].preset-outlined-primary-500`,
			'Layout header Directory Page link',
			{ expectedCount: 1 }
		);
		await assertOutlinedControlContrast(
			'section.bg-surface-900 a[href="mailto:hi@3fp.org"].preset-outlined-primary-500',
			'Overview banner Contact link',
			{ expectedCount: 1 }
		);

		// 3-6. Presence Studio builder view: homepage Edit Core Profile, Use this template,
		//      GroupSiteBlockEditor Hero Edit Core Profile, and Story Edit Core Profile
		const builderData = buildPresencePageData(group, 'builder');
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/presence?view=builder`, data: builderData }
		);

		await assertOutlinedControlContrast(
			'#presence-panel-builder [id^="presence-site-page-panel-"] .bg-surface-950 button.preset-outlined-primary-500',
			'Presence Studio homepage Edit Core Profile button',
			{ expectedCount: 1 }
		);
		await assertOutlinedControlContrast(
			'#presence-panel-builder article.bg-surface-950 button.preset-outlined-primary-500',
			'Presence Studio Use this template button',
			{ minCount: 3 }
		);
		await assertOutlinedControlContrast(
			'aside[aria-label="Section settings"] .bg-surface-950 button.preset-outlined-primary-500',
			'GroupSiteBlockEditor Hero Edit Core Profile button',
			{ expectedCount: 1 }
		);

		// Switch block editor selection to the Story ("About us") section to verify its Edit Core Profile button
		await page.getByRole('button', { name: /^Edit About us, section/i }).click();
		await page.getByText('Story text comes from Core Profile').waitFor({ state: 'visible' });
		await assertOutlinedControlContrast(
			'aside[aria-label="Section settings"] .bg-surface-950 button.preset-outlined-primary-500',
			'GroupSiteBlockEditor Story Edit Core Profile button',
			{ expectedCount: 1 }
		);

		// 7-9. Presence Studio quick view: Add question, Remove question, and GroupSitePreview Open link
		const quickData = buildPresencePageData(group, 'quick');
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/presence?view=quick`, data: quickData }
		);

		await assertOutlinedControlContrast(
			'#presence-panel-quick section.bg-surface-900 button.preset-outlined-primary-500',
			'Presence Studio Add question button',
			{ expectedCount: 1 }
		);
		await assertOutlinedControlContrast(
			'#presence-panel-quick button[aria-label="Remove question 1"].preset-outlined-error-500',
			'Presence Studio Remove question button',
			{ expectedCount: 1 }
		);

		await page.getByRole('button', { name: 'Show Live Preview' }).click();
		await page.locator('#presence-live-preview').waitFor({ state: 'visible' });
		await assertOutlinedControlContrast(
			'#presence-live-preview a.preset-outlined-primary-500',
			'GroupSitePreview Open link',
			{ expectedCount: 1 }
		);

		// 10. Presence Studio rides view without a ride_calendar block: Open Sections & Pages button
		const ridesData = buildPresencePageData(group, 'rides');
		const ridesSiteConfig = {
			...ridesData.siteConfig,
			page_blocks: (ridesData.siteConfig.page_blocks || []).filter(
				(block) => block !== null && block.type !== 'ride_calendar'
			),
			site_pages: (ridesData.siteConfig.site_pages || []).map((sitePage) => ({
				...sitePage,
				blocks: (sitePage.blocks || []).filter((block) => block.type !== 'ride_calendar')
			}))
		};
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{
				pathname: `/groups/${group.slug}/manage/presence?view=rides`,
				data: { ...ridesData, siteConfig: ridesSiteConfig }
			}
		);

		await assertOutlinedControlContrast(
			'#presence-panel-rides .bg-surface-950 button.preset-outlined-primary-500',
			'Presence Studio Open Sections & Pages button',
			{ expectedCount: 1 }
		);
	} finally {
		await context.close();
	}
});

test('Membership Studio views, card headers, alerts, roster rows, and view tabs keep WCAG AA contrast in dark and light modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const group = buildGroupFixture();
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();

	/**
	 * @param {string} selector
	 * @param {number} minRatio
	 * @param {string} label
	 * @param {string} mode
	 */
	async function assertSelectorContrast(selector, minRatio, label, mode) {
		const entries = await auditElements(page, selector);
		assert.ok(
			entries.length > 0,
			`expected visible elements for ${label} (${selector}) in ${mode} mode`
		);
		for (const entry of entries) {
			assert.ok(
				entry.contrastRatio >= minRatio,
				`expected ${label} "${entry.text}" (${selector}) contrast >= ${minRatio} in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
			);
		}
		return entries.length;
	}

	try {
		await page.goto(`${sharedHarness.origin}/groups/${group.slug}/manage/membership`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__GROUP_MANAGE_CONTRAST_READY)
		);

		// 1. Members view
		const membersData = buildMembershipPageData(group, 'members');
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountMembership(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/membership?view=members`, data: membersData }
		);

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			await assertSelectorContrast('.membership-manage .view-tab', 4.5, 'view tab', mode);
			await assertSelectorContrast('.membership-manage .stat-value', 4.5, 'stat value', mode);
			await assertSelectorContrast('.membership-manage .banner-title', 4.5, 'banner title', mode);
			await assertSelectorContrast('.membership-manage .member-name', 4.5, 'member name', mode);
			await assertSelectorContrast(
				'.membership-manage .application-name',
				4.5,
				'application name',
				mode
			);
			await assertSelectorContrast(
				'.membership-manage .notes-callout p',
				4.5,
				'notes callout copy',
				mode
			);
			await assertSelectorContrast('.membership-manage .badge.warning', 4.5, 'warning badge', mode);
			await assertSelectorContrast(
				'.membership-manage .manage-card-header h2',
				4.5,
				'ManageCardHeader heading (members)',
				mode
			);
			await assertSelectorContrast(
				'.membership-manage .manage-card-header span[class*="bg-success-500"]',
				3.0,
				'success ManageCardHeader icon tile (members)',
				mode
			);
		}

		// 2. Program and Tiers view (clean + dirty save bar + owner payment alert notices)
		let alertPatchAttempt = 0;
		await page.route(`**/api/groups/${group.slug}/membership/program`, async (route) => {
			if (route.request().method() !== 'PATCH') {
				await route.continue();
				return;
			}
			alertPatchAttempt += 1;
			if (alertPatchAttempt === 1) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: { paymentEmailsEnabled: false } })
				});
			} else {
				await route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ error: 'Unable to save alert preference.' })
				});
			}
		});

		const programData = buildMembershipPageData(group, 'program');
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountMembership(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/membership?view=program`, data: programData }
		);

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			await assertSelectorContrast('.membership-manage .view-tab', 4.5, 'view tab (program)', mode);
			await assertSelectorContrast(
				'.membership-manage .manage-card-header h2',
				4.5,
				'ManageCardHeader heading (program)',
				mode
			);
			await assertSelectorContrast(
				'.membership-manage .manage-card-header span[class*="bg-success-500"]',
				3.0,
				'success ManageCardHeader icon tile (program)',
				mode
			);
			await assertSelectorContrast(
				'[data-testid="owner-payment-alerts-control"] span[id], [data-testid="owner-payment-alerts-control"] label > span:last-child > span',
				4.5,
				'owner payment alerts control',
				mode
			);
			await assertSelectorContrast(
				'.membership-manage .unified-save-bar .unified-save-copy span',
				4.5,
				'unified save bar (clean)',
				mode
			);
		}

		// Trigger owner payment alert success notice (text-success-300) and dirty unified save bar
		await page.locator('[data-testid="owner-payment-alerts-toggle"]').click();
		await page
			.locator('[data-testid="owner-payment-alerts-control"] [role="status"]')
			.waitFor({ state: 'visible' });

		const ctaInput = page.locator('#setting-cta');
		await ctaInput.fill('Become a Member');
		await page.locator('.membership-manage .unified-save-bar.dirty').waitFor({ state: 'visible' });

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			await assertSelectorContrast(
				'[data-testid="owner-payment-alerts-control"] [role="status"]',
				4.5,
				'owner payment alerts success notice',
				mode
			);
			await assertSelectorContrast(
				'.membership-manage .unified-save-bar.dirty .unified-save-copy span',
				4.5,
				'unified save bar (dirty)',
				mode
			);
		}

		// Trigger owner payment alert error notice (text-error-300)
		await page.locator('[data-testid="owner-payment-alerts-toggle"]').click();
		await page
			.locator('[data-testid="owner-payment-alerts-control"] [role="alert"]')
			.waitFor({ state: 'visible' });

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			await assertSelectorContrast(
				'[data-testid="owner-payment-alerts-control"] [role="alert"]',
				4.5,
				'owner payment alerts error notice',
				mode
			);
		}
	} finally {
		await context.close();
	}
});

test('Presence Studio manager lists, page address field, Remove page button, and Website Color Palette ARIA stay accessible in dark and light modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const group = buildGroupFixture();
	const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
	const page = await context.newPage();

	/**
	 * Assert >= 4.5:1 contrast in resting and hover states for both dark and light modes.
	 *
	 * @param {string} selector
	 * @param {string} label
	 * @param {{ expectedCount?: number }} [options]
	 */
	async function assertButtonContrast(selector, label, options = {}) {
		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			const resting = await auditElements(page, selector);
			if (options.expectedCount !== undefined) {
				assert.equal(
					resting.length,
					options.expectedCount,
					`expected ${options.expectedCount} "${label}" button(s) in ${mode} mode, found ${resting.length}`
				);
			} else {
				assert.ok(resting.length >= 1, `expected "${label}" button in ${mode} mode`);
			}

			for (const entry of resting) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected "${label}" resting contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}

			const target = page.locator(selector).first();
			await target.scrollIntoViewIfNeeded();
			await target.hover();
			const hovered = await auditElements(page, selector);
			assert.ok(hovered.length >= 1, `expected hovered "${label}" button in ${mode} mode`);
			assert.ok(
				hovered[0].contrastRatio >= 4.5,
				`expected "${label}" hover contrast >= 4.5 in ${mode} mode, got ${hovered[0].contrastRatio.toFixed(2)} (${hovered[0].color} on ${hovered[0].backgroundColor})`
			);
			await page.mouse.move(0, 0);
		}
	}

	try {
		await page.goto(`${sharedHarness.origin}/groups/${group.slug}/manage/presence`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (window).__GROUP_MANAGE_CONTRAST_READY)
		);

		// 1. Profile view: Co-Owners & Pending Invitations lists and Remove / Revoke buttons
		const profileBase = buildPresencePageData(group, 'profile');
		const profileData = {
			...profileBase,
			owners: [
				{ user_id: 'owner-1', email: 'owner@biketempe.org' },
				{ user_id: 'owner-2', email: 'coowner@biketempe.org' }
			],
			pendingOwnerInvites: [
				{
					id: 'invite-1',
					invited_email: 'pending@biketempe.org',
					created_at: '2026-02-01T12:00:00Z'
				}
			]
		};
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/presence?view=profile`, data: profileData }
		);

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			const listLabels = await auditElements(
				page,
				'#presence-panel-profile ul.bg-surface-950 li > span'
			);
			assert.equal(
				listLabels.length,
				3,
				`expected 3 manager/invite list labels in ${mode} mode, found ${listLabels.length}`
			);
			for (const entry of listLabels) {
				assert.ok(
					entry.contrastRatio >= 4.5,
					`expected manager list label "${entry.text}" contrast >= 4.5 in ${mode} mode, got ${entry.contrastRatio.toFixed(2)} (${entry.color} on ${entry.backgroundColor})`
				);
			}
		}

		await assertButtonContrast(
			'#presence-panel-profile ul.bg-surface-950 button.preset-outlined-error-500',
			'Co-owner Remove',
			{ expectedCount: 1 }
		);
		await assertButtonContrast(
			'#presence-panel-profile ul.bg-surface-950 button.preset-outlined-warning-500',
			'Pending invitation Revoke',
			{ expectedCount: 1 }
		);

		// 2. Builder view: non-home page .page-address-field and Remove page button
		const builderBase = buildPresencePageData(group, 'builder');
		const builderData = {
			...builderBase,
			siteConfig: {
				...builderBase.siteConfig,
				site_pages: [
					...(builderBase.siteConfig.site_pages || []),
					{
						id: 'about-page',
						slug: 'about',
						title: 'About Us',
						nav_label: 'About Us',
						description: 'Learn about our advocacy and community rides.',
						is_home: false,
						show_in_nav: true,
						nav_order: 1,
						blocks: []
					}
				]
			}
		};
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/presence?view=builder`, data: builderData }
		);

		await page.getByRole('tab', { name: 'About Us' }).click();
		await page.locator('#presence-panel-builder .page-address-field').waitFor({ state: 'visible' });

		for (const isDark of [true, false]) {
			await setColorMode(page, isDark);
			const mode = isDark ? 'dark' : 'light';

			const slashPrefix = await auditElements(
				page,
				'#presence-panel-builder .page-address-field > span'
			);
			assert.equal(
				slashPrefix.length,
				1,
				`expected 1 .page-address-field slash prefix in ${mode} mode, found ${slashPrefix.length}`
			);
			assert.ok(
				slashPrefix[0].contrastRatio >= 4.5,
				`expected .page-address-field "/" prefix contrast >= 4.5 in ${mode} mode, got ${slashPrefix[0].contrastRatio.toFixed(2)} (${slashPrefix[0].color} on ${slashPrefix[0].backgroundColor})`
			);

			const slugInput = await auditElements(
				page,
				'#presence-panel-builder .page-address-field > input'
			);
			assert.equal(
				slugInput.length,
				1,
				`expected 1 .page-address-field input in ${mode} mode, found ${slugInput.length}`
			);
			assert.ok(
				slugInput[0].contrastRatio >= 4.5,
				`expected .page-address-field input contrast >= 4.5 in ${mode} mode, got ${slugInput[0].contrastRatio.toFixed(2)} (${slugInput[0].color} on ${slugInput[0].backgroundColor})`
			);
		}

		await assertButtonContrast(
			'#presence-panel-builder button.preset-outlined-error-500',
			'Remove page',
			{ expectedCount: 1 }
		);

		// 3. Appearance view: Website Color Palette role="group" and aria-pressed state
		const appearanceBase = buildPresencePageData(group, 'appearance');
		const appearanceData = {
			...appearanceBase,
			siteConfig: {
				...appearanceBase.siteConfig,
				theme_mode: 'derived'
			}
		};
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{ pathname: `/groups/${group.slug}/manage/presence?view=appearance`, data: appearanceData }
		);

		const paletteGroup = page.locator(
			'#presence-panel-appearance [role="group"][aria-label="Website color palette"]'
		);
		await paletteGroup.waitFor({ state: 'visible' });

		const readPalettePressedStates = async () =>
			paletteGroup.locator('button').evaluateAll((buttons) =>
				buttons.map((button) => ({
					label: (button.querySelector('.font-bold')?.textContent || '').trim(),
					pressed: button.getAttribute('aria-pressed')
				}))
			);

		assert.deepEqual(await readPalettePressedStates(), [
			{ label: 'From group brand', pressed: 'true' },
			{ label: 'Trailhead', pressed: 'false' },
			{ label: 'Golden hour', pressed: 'false' },
			{ label: 'Open road', pressed: 'false' }
		]);

		await paletteGroup.getByRole('button', { name: /Trailhead/i }).click();
		assert.deepEqual(await readPalettePressedStates(), [
			{ label: 'From group brand', pressed: 'false' },
			{ label: 'Trailhead', pressed: 'true' },
			{ label: 'Golden hour', pressed: 'false' },
			{ label: 'Open road', pressed: 'false' }
		]);

		await paletteGroup.getByRole('button', { name: /From group brand/i }).click();
		assert.deepEqual(await readPalettePressedStates(), [
			{ label: 'From group brand', pressed: 'true' },
			{ label: 'Trailhead', pressed: 'false' },
			{ label: 'Golden hour', pressed: 'false' },
			{ label: 'Open road', pressed: 'false' }
		]);

		// Custom hex colors not matching any preset must report aria-pressed="false" on every button
		const customAppearanceData = {
			...appearanceData,
			siteConfig: {
				...appearanceData.siteConfig,
				theme_mode: 'custom',
				theme_colors: {
					primary: '#123456',
					secondary: '#234567',
					accent: '#345678',
					surface: '#F9FAFB'
				}
			}
		};
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPresence(payload);
			},
			{
				pathname: `/groups/${group.slug}/manage/presence?view=appearance`,
				data: customAppearanceData
			}
		);

		assert.deepEqual(await readPalettePressedStates(), [
			{ label: 'From group brand', pressed: 'false' },
			{ label: 'Trailhead', pressed: 'false' },
			{ label: 'Golden hour', pressed: 'false' },
			{ label: 'Open road', pressed: 'false' }
		]);
	} finally {
		await context.close();
	}
});
