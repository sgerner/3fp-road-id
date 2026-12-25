import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import {
	buildUniqueRovingDomTokens,
	encodeRovingDomToken,
	resolveAccessibleTabListName,
	resolveEnabledTabFallback,
	resolveRequiredId,
	resolveRovingTabKey,
	resolveTabListOrientation
} from '../components/ui/rovingTabs.js';
import { syncSiteConfigWithCoreGroup } from '../groups/presenceStudio.js';
import { buildDefaultGroupSiteConfig } from '../microsites/config.js';
import { createGroupSitePage, normalizeGroupSitePages } from '../microsites/pages.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const SVG_DATA_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#d7f205"/><circle cx="64" cy="64" r="34" fill="#0b2533"/></svg>'
	);

/**
 * @param {{ initialView?: string, customSitePages?: any[] | null }} [options]
 */
function buildPresenceFixture({ initialView = 'profile', customSitePages = null } = {}) {
	const group = {
		id: 'group-stbc',
		slug: 'southern-tier-bicycle-club',
		microsite_slug: 'southerntierbike',
		name: 'Southern Tier Bicycle Club',
		tagline: 'Friendly road and gravel rides across Binghamton and Endicott.',
		description:
			'Weekly no-drop rides, century prep, and welcoming group rollouts across the Southern Tier.',
		city: 'Binghamton',
		state_region: 'NY',
		country: 'US',
		zip_code: '13901',
		latitude: 42.0987,
		longitude: -75.918,
		logo_url: SVG_DATA_LOGO,
		cover_photo_url: '',
		website_url: 'https://southerntierbicycleclub.example.org',
		public_contact_email: 'rides@southerntierbicycleclub.example.org',
		public_phone_number: '607-555-0142',
		preferred_contact_method_instructions: 'Email or message us before your first Saturday ride.',
		how_to_join_instructions: 'Meet 15 minutes early with a helmet, water, and rear light.',
		membership_info: 'Annual club membership supports ride insurance and route markings.',
		activity_frequency: 'Weekly on Tuesdays and Saturdays',
		typical_activity_day_time: 'Saturdays at 8:00 AM',
		preferred_cta_kind: 'auto',
		preferred_cta_label: '',
		preferred_cta_url: '',
		social_links: { instagram: 'southerntierbike' }
	};

	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const baseSiteConfig = customSitePages
		? {
				...defaultSiteConfig,
				site_pages: normalizeGroupSitePages(customSitePages, {
					homeBlocks: defaultSiteConfig.page_blocks
				})
			}
		: defaultSiteConfig;
	const siteConfig = syncSiteConfigWithCoreGroup(baseSiteConfig, group);

	return {
		group,
		is_admin: false,
		can_manage_social: true,
		sponsorship_requests: [],
		group_types: [{ id: 1, name: 'Riding Club' }],
		audience_focuses: [{ id: 1, name: 'All Riders' }],
		riding_disciplines: [{ id: 1, name: 'Road' }],
		skill_levels: [{ id: 1, name: 'Casual / No-Drop' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1],
			riding_discipline_ids: [1],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'organizer@southerntierbicycleclub.example.org' }],
		donation_account: null,
		membership_billing_guard: { active_tier_count: 0 },
		stripe_status: '',
		stripe_reason: '',
		current_user_id: 'owner-1',
		current_profile: {
			user_id: 'owner-1',
			email: 'organizer@southerntierbicycleclub.example.org',
			admin: false
		},
		turnstileEnabled: false,
		customDomainIngressEnabled: true,
		micrositeSlug: 'southerntierbike',
		availableGroups: [
			{
				id: group.id,
				slug: group.slug,
				name: group.name,
				city: group.city,
				state_region: group.state_region
			}
		],
		groupTypeNames: ['Riding Club'],
		recommendedSiteTemplateId: 'community',
		siteConfig,
		defaultSiteConfig,
		previewPath: '/southerntierbike',
		directoryPreviewPath: `/groups/${group.slug}`,
		liveUrl: 'https://3fp.org/southerntierbike',
		directoryUrl: `https://3fp.org/groups/${group.slug}`,
		initialView,
		saved: '',
		generated: '',
		reset: ''
	};
}

function buildEmailFixture() {
	return {
		group: {
			id: 'group-stbc',
			slug: 'southern-tier-bicycle-club',
			name: 'Southern Tier Bicycle Club',
			tagline: 'Friendly road and gravel rides across Binghamton.',
			website_url: 'https://southerntierbicycleclub.example.org',
			logo_url: SVG_DATA_LOGO
		},
		defaultActionUrl: 'https://3fp.org/groups/southern-tier-bicycle-club',
		audienceSummary: {
			active: 42,
			past_due: 3,
			cancelled: 5,
			newsletter: 18
		},
		senderDomains: [
			{
				id: 'sender-1',
				domain: 'southerntierbicycleclub.example.org',
				from_name: 'Southern Tier Bicycle Club',
				from_local_part: 'rides',
				sender_email: 'rides@southerntierbicycleclub.example.org',
				reply_to_email: 'rides@southerntierbicycleclub.example.org',
				is_default: true,
				ses_verified_for_sending: true,
				dns_records: []
			}
		],
		customDomainIngressEnabled: true,
		siteDomains: [],
		emailHistory: [
			{
				id: 'camp-1',
				campaign_name: 'Spring Kickoff Rollout',
				subject_template: 'Saturday rollout starts at 8 AM',
				status: 'draft',
				updated_at: '2026-04-01T12:00:00Z',
				audience_filters: {
					statuses: ['active'],
					subscribers: true,
					sender_domain_id: 'sender-1'
				}
			}
		],
		welcomeFailures: []
	};
}

function buildMembershipFixture() {
	return {
		slug: 'southern-tier-bicycle-club',
		initial_view: 'members',
		program_data: {
			group: {
				id: 'group-stbc',
				slug: 'southern-tier-bicycle-club',
				name: 'Southern Tier Bicycle Club'
			},
			program: {
				enabled: true,
				access_mode: 'public',
				cta_label: 'Join Club',
				contribution_mode: 'donation',
				default_tier_id: 'tier-1',
				policy_markdown: 'Cancel anytime.',
				policy_version: 1
			},
			tiers: [
				{
					id: 'tier-1',
					name: 'Club Supporter',
					description: 'Annual club membership',
					monthly_amount_cents: 0,
					annual_amount_cents: 0,
					is_default: true,
					is_active: true
				}
			],
			stripe_connection: null,
			form_fields: []
		},
		applications: [
			{
				id: 'app-long-email',
				status: 'submitted',
				submitted_at: '2026-04-02T14:00:00Z',
				policy_version_accepted: 1,
				selected_tier: { id: 'tier-1', name: 'Club Supporter' },
				applicant_profile: {
					full_name: 'Christopher Montgomery-Fitzgerald',
					email: 'christopher.montgomery-fitzgerald@eastvalleybicycles.org',
					phone: '607-555-0188'
				},
				answers: []
			}
		],
		members: [
			{
				id: 'member-1',
				status: 'active',
				created_at: '2026-03-15T12:00:00Z',
				tier: { id: 'tier-1', name: 'Club Supporter' },
				profile: {
					full_name: 'Alex Rider',
					email: 'alex@example.org',
					phone: '607-555-0199'
				}
			}
		]
	};
}

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/** @type {any} */
let sharedHarness = null;

before(async () => {
	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups/southern-tier-bicycle-club/manage/presence');
				},
				state: {},
				data: {
					turnstileEnabled: false
				}
			};
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function refreshAll() {}
			export function replaceState(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
				}
			}
			export async function goto(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
				}
			}
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'virtual:RovingTabOrphanSSR.svelte': `
			<script>
				import RovingTab from '/src/lib/components/ui/RovingTab.svelte';
			</script>
			<RovingTab id="orphan-tab" panelId="orphan-panel" value="orphan">Orphan</RovingTab>
		`,
		'virtual:HeavyProbeChildSSR.svelte': `
			<script>
				let { onInit } = $props();
				onInit?.();
			</script>
			<div data-heavy-child="true">Heavy subtree</div>
		`,
		'virtual:LazyTabPanelSSR.svelte': `
			<script>
				import TabPanelShell from '/src/lib/components/ui/TabPanelShell.svelte';
				import HeavyProbeChildSSR from 'virtual:HeavyProbeChildSSR.svelte';
				let { panelId, tabId, active, onRenderChild } = $props();
			</script>
			<TabPanelShell {panelId} {tabId} {active}>
				<HeavyProbeChildSSR onInit={onRenderChild} />
			</TabPanelShell>
		`,
		'virtual:RovingTabListHarnessSSR.svelte': `
			<script>
				import RovingTabList from '/src/lib/components/ui/RovingTabList.svelte';
				import RovingTab from '/src/lib/components/ui/RovingTab.svelte';
				import TabPanelShell from '/src/lib/components/ui/TabPanelShell.svelte';
				let {
					ariaLabel = undefined,
					ariaLabelledby = undefined,
					orientation = undefined,
					ariaOrientation = undefined,
					value = 'alpha',
					tabId = 'tab-alpha',
					panelId = 'panel-alpha',
					disabledAlpha = false,
					extraTabindex = undefined
				} = $props();
			</script>
			<RovingTabList
				{ariaLabel}
				{ariaLabelledby}
				{orientation}
				aria-orientation={ariaOrientation}
				{value}
				values={['alpha', 'beta']}
				tabindex={extraTabindex}
			>
				<RovingTab id={tabId} {panelId} value="alpha" disabled={disabledAlpha}>Alpha</RovingTab>
				<RovingTab id="tab-beta" panelId="panel-beta" value="beta">Beta</RovingTab>
			</RovingTabList>
			<TabPanelShell {panelId} {tabId} active={value === 'alpha'}>
				<p>Alpha body</p>
			</TabPanelShell>
			<TabPanelShell panelId="panel-beta" tabId="tab-beta" active={value === 'beta'}>
				<p>Beta body</p>
			</TabPanelShell>
		`,
		'virtual:PresenceStudioHarness.svelte': `
			<script>
				import ManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
				import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
				let { data } = $props();
			</script>
			<ManageLayout {data}>
				<PresenceStudioPage {data} form={null} />
			</ManageLayout>
		`,
		'virtual:ArtworkStudioHarness.svelte': `
			<script>
				import ArtworkStudioModal from '/src/lib/components/ai/ArtworkStudioModal.svelte';
				let open = $state(true);
				let candidates = $state([]);
			</script>
			<div class="p-6">
				<button id="artwork-opener" class="btn preset-tonal-surface" type="button" onclick={() => (open = true)}>
					Open cover art studio
				</button>
				<ArtworkStudioModal
					bind:open
					bind:candidates
					target="group"
					heading="Create cover art"
					buildContext={() => ({
						name: 'Southern Tier Bicycle Club',
						city: 'Binghamton',
						state_region: 'NY'
					})}
				/>
			</div>
		`,
		'virtual:EmailStudioHarness.svelte': `
			<script>
				import EmailStudioPage from '/src/routes/groups/[slug]/manage/email/+page.svelte';
				let { data } = $props();
			</script>
			<EmailStudioPage {data} />
		`,
		'virtual:EmailCanvasStandaloneHarness.svelte': `
			<script>
				import GroupEmailCanvas from '/src/lib/components/groups/GroupEmailCanvas.svelte';
				let mounted = $state(true);
				if (typeof window !== 'undefined') {
					window.__unmountStandaloneEmailCanvas = () => {
						mounted = false;
					};
				}
			</script>
			{#if mounted}
				<div class="card preset-outlined-surface-200-800 overflow-hidden">
					<GroupEmailCanvas groupName="Southern Tier Bicycle Club" />
				</div>
			{/if}
		`,
		'virtual:MembershipStudioHarness.svelte': `
			<script>
				import MembershipStudioPage from '/src/routes/groups/[slug]/manage/membership/+page.svelte';
				let { data } = $props();
			</script>
			<MembershipStudioPage {data} />
		`,
		'virtual:PrimitivesDynamicHarness.svelte': `
			<script>
				import RovingTabList from '/src/lib/components/ui/RovingTabList.svelte';
				import RovingTab from '/src/lib/components/ui/RovingTab.svelte';
				import TabPanelShell from '/src/lib/components/ui/TabPanelShell.svelte';

				let activeHorizontal = $state('alpha');
				let disabledMap = $state({ alpha: false, beta: false, gamma: false });
				let activeVertical = $state('overview');

				if (typeof window !== 'undefined') {
					window.__setDynamicTabDisabled = (key, flag) => {
						disabledMap = { ...disabledMap, [key]: flag };
					};
				}
			</script>
			<div class="space-y-6 p-4">
				<div class="flex gap-2">
					<button
						id="toggle-disable-beta"
						type="button"
						class="btn btn-sm preset-tonal-surface"
						onclick={() => (disabledMap = { ...disabledMap, beta: !disabledMap.beta })}
					>
						Toggle Beta Disabled
					</button>
					<button
						id="before-dynamic-tablist"
						type="button"
						class="btn btn-sm preset-tonal-surface"
					>
						Before Dynamic Tablist
					</button>
				</div>

				<RovingTabList
					ariaLabel="Dynamic horizontal tabs"
					value={activeHorizontal}
					values={['alpha', 'beta', 'gamma']}
					onSelect={(next) => (activeHorizontal = next)}
					class="flex gap-2"
				>
					<RovingTab
						id="dyn-tab-alpha"
						panelId="dyn-panel-alpha"
						value="alpha"
						disabled={disabledMap.alpha}
					>
						Alpha
					</RovingTab>
					<RovingTab
						id="dyn-tab-beta"
						panelId="dyn-panel-beta"
						value="beta"
						disabled={disabledMap.beta}
					>
						Beta
					</RovingTab>
					<RovingTab
						id="dyn-tab-gamma"
						panelId="dyn-panel-gamma"
						value="gamma"
						disabled={disabledMap.gamma}
					>
						Gamma
					</RovingTab>
				</RovingTabList>

				<TabPanelShell
					panelId="dyn-panel-alpha"
					tabId="dyn-tab-alpha"
					active={activeHorizontal === 'alpha'}
				>
					<button id="dyn-alpha-action" type="button">Alpha action</button>
				</TabPanelShell>
				<TabPanelShell
					panelId="dyn-panel-beta"
					tabId="dyn-tab-beta"
					active={activeHorizontal === 'beta'}
				>
					<button id="dyn-beta-action" type="button">Beta action</button>
				</TabPanelShell>
				<TabPanelShell
					panelId="dyn-panel-gamma"
					tabId="dyn-tab-gamma"
					active={activeHorizontal === 'gamma'}
				>
					<button id="dyn-gamma-action" type="button">Gamma action</button>
				</TabPanelShell>

				<RovingTabList
					ariaLabel="Vertical studio sections"
					orientation="vertical"
					value={activeVertical}
					values={['overview', 'details', 'history']}
					onSelect={(next) => (activeVertical = next)}
					class="flex flex-col gap-2"
				>
					<RovingTab id="vert-tab-overview" panelId="vert-panel-overview" value="overview">
						Overview
					</RovingTab>
					<RovingTab id="vert-tab-details" panelId="vert-panel-details" value="details">
						Details
					</RovingTab>
					<RovingTab id="vert-tab-history" panelId="vert-panel-history" value="history">
						History
					</RovingTab>
				</RovingTabList>

				<TabPanelShell
					panelId="vert-panel-overview"
					tabId="vert-tab-overview"
					active={activeVertical === 'overview'}
				>
					<p>Overview panel</p>
				</TabPanelShell>
				<TabPanelShell
					panelId="vert-panel-details"
					tabId="vert-tab-details"
					active={activeVertical === 'details'}
				>
					<p>Details panel</p>
				</TabPanelShell>
				<TabPanelShell
					panelId="vert-panel-history"
					tabId="vert-tab-history"
					active={activeVertical === 'history'}
				>
					<p>History panel</p>
				</TabPanelShell>
			</div>
		`,
		'virtual:studio-mount': `
			import { mount } from 'svelte';
			import '/src/app.css';

			const shell = window.__STUDIO_SHELL;
			const loader =
				shell === 'artwork'
					? () => import('virtual:ArtworkStudioHarness.svelte')
					: shell === 'email'
						? () => import('virtual:EmailStudioHarness.svelte')
						: shell === 'email-canvas-standalone'
							? () => import('virtual:EmailCanvasStandaloneHarness.svelte')
							: shell === 'membership'
								? () => import('virtual:MembershipStudioHarness.svelte')
								: shell === 'primitives'
									? () => import('virtual:PrimitivesDynamicHarness.svelte')
									: () => import('virtual:PresenceStudioHarness.svelte');

			const { default: Component } = await loader();
			mount(Component, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
	let handleRequest = (_req, res) => {
		res.statusCode = 503;
		res.end('Starting');
	};
	const server = http.createServer((req, res) => handleRequest(req, res));
	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-roving-tablist-test-'));
	const vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: tempCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/groups/[slug]/manage/+layout.svelte',
				'src/routes/groups/[slug]/manage/presence/+page.svelte',
				'src/routes/groups/[slug]/manage/email/+page.svelte',
				'src/routes/groups/[slug]/manage/membership/+page.svelte',
				'src/lib/components/ai/ArtworkStudioModal.svelte'
			]
		},
		plugins: [
			{
				name: 'roving-tablist-virtual-entries',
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
		server: { middlewareMode: true, hmr: { server } }
	});

	const fixtures = new Map();
	let nextFixtureId = 1;
	/** @param {Record<string, any>} payload */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

	handleRequest = async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (url.pathname === '/api/groups/check-microsite-slug') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ available: true, reason: 'current' }));
				return;
			}

			if (url.pathname.endsWith('/domains') && req.method === 'GET') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: { domains: [] } }));
				return;
			}

			if (url.pathname.endsWith('/domains/search') && req.method === 'POST') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ data: { results: [] } }));
				return;
			}

			if (url.pathname.startsWith('/__test/studio')) {
				const shell = url.searchParams.get('shell') || 'presence';
				const theme = url.searchParams.get('theme') || '';
				const id = url.searchParams.get('id') || '';
				const fixtureData = fixtures.get(id) || {};
				const serializedData = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
				const serializedShell = JSON.stringify(shell);
				const themeAttr = theme === '3fp' ? ' data-theme="3fp"' : '';
				const rawHtml = `<!doctype html>
<html lang="en"${themeAttr} class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div class="app-shell">
		<main id="main-content" tabindex="-1" class="min-w-0 p-4">
			<button id="before-workspace-probe" type="button" class="sr-only">Focus before workspace</button>
			<div id="app"></div>
		</main>
	</div>
	<script>
		window.__STUDIO_SHELL = ${serializedShell};
		window.__FIXTURE_DATA = ${serializedData};
	</script>
	<script type="module" src="/@id/__x00__virtual:studio-mount"></script>
</body>
</html>`;

				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(/** @type {any} */ (err)?.stack || err));
		}
	};

	sharedHarness = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		registerFixture,
		async close() {
			await vite.close();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(tempCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

test('rovingTabs helpers enforce accessible names, ID tokens, and ArrowLeft/ArrowRight/Home/End wrap-around', () => {
	assert.deepEqual(resolveAccessibleTabListName({ ariaLabel: '  Studio views  ' }), {
		'aria-label': 'Studio views',
		'aria-labelledby': undefined
	});
	assert.deepEqual(
		resolveAccessibleTabListName({
			ariaLabel: 'Fallback label',
			ariaLabelledby: ' heading-id '
		}),
		{
			'aria-label': undefined,
			'aria-labelledby': 'heading-id'
		}
	);
	assert.throws(
		() => resolveAccessibleTabListName({}),
		/RovingTabList requires a non-empty ariaLabel or ariaLabelledby prop/
	);
	assert.throws(
		() => resolveAccessibleTabListName({ ariaLabel: '   ', ariaLabelledby: '' }),
		/RovingTabList requires a non-empty ariaLabel or ariaLabelledby prop/
	);

	assert.equal(resolveRequiredId(' presence-tab-profile ', 'Bad id'), 'presence-tab-profile');
	assert.throws(() => resolveRequiredId('', 'Bad id'), /Bad id/);
	assert.throws(() => resolveRequiredId('has space', 'Bad id'), /Bad id/);

	assert.equal(resolveRovingTabKey('ArrowRight', 0, 4), 1);
	assert.equal(resolveRovingTabKey('ArrowRight', 3, 4), 0);
	assert.equal(resolveRovingTabKey('ArrowLeft', 0, 4), 3);
	assert.equal(resolveRovingTabKey('ArrowLeft', 2, 4), 1);
	assert.equal(resolveRovingTabKey('ArrowDown', 0, 4), -1);
	assert.equal(resolveRovingTabKey('ArrowUp', 0, 4), -1);
	assert.equal(resolveRovingTabKey('Home', 3, 4), 0);
	assert.equal(resolveRovingTabKey('End', 0, 4), 3);
	assert.equal(resolveRovingTabKey('Tab', 0, 4), -1);
	assert.equal(resolveRovingTabKey('Enter', 0, 4), -1);
	assert.equal(resolveRovingTabKey('ArrowRight', -1, 4), -1);
	assert.equal(resolveRovingTabKey('ArrowRight', 0, 0), -1);

	assert.equal(resolveTabListOrientation({}), 'horizontal');
	assert.equal(resolveTabListOrientation({ orientation: 'vertical' }), 'vertical');
	assert.equal(resolveTabListOrientation({ ariaOrientation: 'vertical' }), 'vertical');
	assert.throws(
		() => resolveTabListOrientation({ orientation: 'diagonal' }),
		/orientation must be "horizontal" or "vertical"/
	);
	assert.throws(
		() =>
			resolveTabListOrientation({
				orientation: 'horizontal',
				ariaOrientation: 'vertical'
			}),
		/conflicting orientation and aria-orientation/
	);

	assert.equal(resolveRovingTabKey('ArrowDown', 0, 4, 'vertical'), 1);
	assert.equal(resolveRovingTabKey('ArrowDown', 3, 4, 'vertical'), 0);
	assert.equal(resolveRovingTabKey('ArrowUp', 0, 4, 'vertical'), 3);
	assert.equal(resolveRovingTabKey('ArrowUp', 2, 4, 'vertical'), 1);
	assert.equal(resolveRovingTabKey('ArrowRight', 0, 4, 'vertical'), -1);
	assert.equal(resolveRovingTabKey('ArrowLeft', 0, 4, 'vertical'), -1);
	assert.equal(resolveRovingTabKey('Home', 3, 4, 'vertical'), 0);
	assert.equal(resolveRovingTabKey('End', 0, 4, 'vertical'), 3);

	const trickyRawIds = ['home', 'a/b', 'a_2Fb', 'a_002fb', 'a%2Fb', '', 'page with space'];
	const encodedTokens = buildUniqueRovingDomTokens(trickyRawIds);
	assert.equal(new Set(encodedTokens).size, trickyRawIds.length);
	for (const token of encodedTokens) {
		assert.ok(token.length > 0 && !/\s/.test(token), `Expected valid DOM token, got "${token}"`);
	}
	assert.notEqual(encodeRovingDomToken('a/b'), encodeRovingDomToken('a_2Fb'));
	assert.deepEqual(buildUniqueRovingDomTokens(['dup/id', 'dup/id']), [
		'dup_002fid',
		'dup_002fid__2'
	]);

	assert.equal(
		resolveEnabledTabFallback(
			[
				{ value: 'alpha', disabled: false },
				{ value: 'beta', disabled: true },
				{ value: 'gamma', disabled: false }
			],
			'beta'
		),
		'gamma'
	);
	assert.equal(
		resolveEnabledTabFallback(
			[
				{ value: 'alpha', disabled: false },
				{ value: 'beta', disabled: true },
				{ value: 'gamma', disabled: true }
			],
			'gamma'
		),
		'alpha'
	);
	assert.equal(
		resolveEnabledTabFallback(
			[
				{ value: 'alpha', disabled: true },
				{ value: 'beta', disabled: true }
			],
			'alpha'
		),
		null
	);
});

test('SSR primitives enforce accessible tablist naming, omit tablist tabindex, validate IDs, and gate inactive TabPanelShell children', async () => {
	const { render } = await sharedHarness.vite.ssrLoadModule('svelte/server');
	const { default: RovingTabListHarnessSSR } = await sharedHarness.vite.ssrLoadModule(
		'virtual:RovingTabListHarnessSSR.svelte'
	);
	const { default: RovingTabOrphanSSR } = await sharedHarness.vite.ssrLoadModule(
		'virtual:RovingTabOrphanSSR.svelte'
	);
	const { default: LazyTabPanelSSR } = await sharedHarness.vite.ssrLoadModule(
		'virtual:LazyTabPanelSSR.svelte'
	);

	assert.throws(
		() => render(RovingTabListHarnessSSR, { props: {} }).body,
		/RovingTabList requires a non-empty ariaLabel or ariaLabelledby prop/
	);
	assert.throws(
		() => render(RovingTabOrphanSSR, { props: {} }).body,
		/RovingTab must be rendered inside a RovingTabList/
	);
	assert.throws(
		() =>
			render(RovingTabListHarnessSSR, {
				props: { ariaLabel: 'Test tabs', tabId: 'invalid id' }
			}).body,
		/RovingTab requires a non-empty whitespace-free id prop/
	);
	assert.throws(
		() =>
			render(RovingTabListHarnessSSR, {
				props: { ariaLabel: 'Test tabs', panelId: '   ' }
			}).body,
		/RovingTab requires a non-empty whitespace-free panelId prop/
	);

	const renderedHarness = render(RovingTabListHarnessSSR, {
		props: {
			ariaLabel: 'Workspace tabs',
			value: 'alpha',
			extraTabindex: -1
		}
	});
	assert.match(renderedHarness.body, /role="tablist"[^>]*aria-label="Workspace tabs"/);
	const tablistTagMatch = renderedHarness.body.match(/<div[^>]*role="tablist"[^>]*>/);
	assert.ok(tablistTagMatch, 'Expected rendered role="tablist" container');
	assert.doesNotMatch(
		tablistTagMatch[0],
		/tabindex=/,
		'Expected RovingTabList never to render tabindex on role="tablist"'
	);
	assert.match(
		renderedHarness.body,
		/id="tab-alpha"[^>]*aria-selected="true"[^>]*aria-controls="panel-alpha"[^>]*tabindex="0"/
	);
	assert.match(
		renderedHarness.body,
		/id="tab-beta"[^>]*aria-selected="false"[^>]*aria-controls="panel-beta"[^>]*tabindex="-1"/
	);
	assert.doesNotMatch(tablistTagMatch[0], /aria-orientation=/);

	const verticalHarness = render(RovingTabListHarnessSSR, {
		props: {
			ariaLabel: 'Vertical tabs',
			orientation: 'vertical',
			value: 'alpha'
		}
	});
	assert.match(
		verticalHarness.body,
		/<div[^>]*role="tablist"[^>]*aria-orientation="vertical"[^>]*aria-label="Vertical tabs"/
	);
	assert.throws(
		() =>
			render(RovingTabListHarnessSSR, {
				props: { ariaLabel: 'Invalid orientation tabs', ariaOrientation: 'diagonal' }
			}).body,
		/orientation must be "horizontal" or "vertical"/
	);

	const disabledSelectedSsr = render(RovingTabListHarnessSSR, {
		props: {
			ariaLabel: 'Disabled initial tab',
			value: 'alpha',
			disabledAlpha: true
		}
	});
	assert.match(
		disabledSelectedSsr.body,
		/id="tab-alpha"[^>]*aria-selected="false"[^>]*disabled[^>]*tabindex="-1"/
	);
	assert.match(disabledSelectedSsr.body, /id="tab-beta"[^>]*aria-selected="true"[^>]*tabindex="0"/);

	let inactiveChildrenEvaluated = 0;
	const onRenderChild = () => {
		inactiveChildrenEvaluated += 1;
		return '';
	};

	const inactiveShell = render(LazyTabPanelSSR, {
		props: {
			panelId: 'lazy-panel',
			tabId: 'lazy-tab',
			active: false,
			onRenderChild
		}
	});
	const inactiveBody = inactiveShell.body;
	assert.equal(
		inactiveChildrenEvaluated,
		0,
		'Expected inactive TabPanelShell not to evaluate or mount children snippet'
	);
	assert.match(
		inactiveBody,
		/<div[^>]*id="lazy-panel"[^>]*role="tabpanel"[^>]*aria-labelledby="lazy-tab"[^>]*hidden/
	);
	assert.doesNotMatch(inactiveBody, /Heavy subtree/);

	const activeShell = render(LazyTabPanelSSR, {
		props: {
			panelId: 'lazy-panel',
			tabId: 'lazy-tab',
			active: true,
			onRenderChild
		}
	});
	const activeBody = activeShell.body;
	assert.equal(inactiveChildrenEvaluated, 1);
	assert.doesNotMatch(activeBody, /\bhidden\b/);
	assert.match(activeBody, /Heavy subtree/);
});

/**
 * Inspects a live DOM `role="tablist"` and asserts WCAG / WAI-ARIA Tabs contracts:
 * - non-empty accessible name (`aria-label` or `aria-labelledby`)
 * - no `tabindex` attribute on the `role="tablist"` container
 * - exactly 1 `tabindex="0"` + `aria-selected="true"` tab and `tabindex="-1"` on inactive tabs
 * - every `role="tab"` has `aria-controls` pointing to a mounted `role="tabpanel"` shell
 *   whose `aria-labelledby` points back to the tab's `id` and whose `hidden` state matches
 *
 * @param {import('playwright').Page} page
 * @param {string} tablistSelector
 */
async function assertTabListContract(page, tablistSelector) {
	const snapshot = await page.evaluate((selector) => {
		const tablist = document.querySelector(selector);
		if (!tablist) {
			return null;
		}
		const ariaLabel = (tablist.getAttribute('aria-label') || '').trim();
		const ariaLabelledby = (tablist.getAttribute('aria-labelledby') || '').trim();
		const labelledbyText = ariaLabelledby
			? ariaLabelledby
					.split(/\s+/)
					.map((id) => document.getElementById(id)?.textContent?.trim() || '')
					.filter(Boolean)
					.join(' ')
			: '';

		const tabs = Array.from(tablist.querySelectorAll('[role="tab"]')).filter(
			(el) => el.closest('[role="tablist"]') === tablist
		);

		const tabDetails = tabs.map((tab) => {
			const id = tab.getAttribute('id') || '';
			const panelId = tab.getAttribute('aria-controls') || '';
			const panel = panelId ? document.getElementById(panelId) : null;
			return {
				id,
				ariaSelected: tab.getAttribute('aria-selected'),
				tabIndexAttr: tab.getAttribute('tabindex'),
				panelId,
				panelExists: Boolean(panel),
				panelRole: panel?.getAttribute('role') || null,
				panelLabelledby: panel?.getAttribute('aria-labelledby') || null,
				panelHidden: panel ? panel.hidden : null,
				panelDisplay: panel ? getComputedStyle(panel).display : null,
				panelChildCount: panel ? panel.childElementCount : -1
			};
		});

		return {
			role: tablist.getAttribute('role'),
			tablistTabindex: tablist.getAttribute('tabindex'),
			accessibleName: labelledbyText || ariaLabel,
			presentationGroupCount: Array.from(tablist.querySelectorAll('[role="presentation"]')).filter(
				(el) => el.closest('[role="tablist"]') === tablist
			).length,
			tabs: tabDetails
		};
	}, tablistSelector);

	assert.ok(snapshot, `Expected tablist ${tablistSelector} to exist`);
	assert.equal(snapshot.role, 'tablist');
	assert.equal(
		snapshot.tablistTabindex,
		null,
		`Expected ${tablistSelector} to omit tabindex attribute`
	);
	assert.ok(
		snapshot.accessibleName.length > 0,
		`Expected ${tablistSelector} to expose a non-empty accessible name`
	);
	assert.ok(snapshot.tabs.length >= 2, `Expected >= 2 tabs in ${tablistSelector}`);

	const zeroTabStops = snapshot.tabs.filter((tab) => tab.tabIndexAttr === '0');
	const selectedTabs = snapshot.tabs.filter((tab) => tab.ariaSelected === 'true');
	assert.equal(
		zeroTabStops.length,
		1,
		`Expected exactly 1 tabindex="0" tab in ${tablistSelector}, got ${JSON.stringify(snapshot.tabs)}`
	);
	assert.equal(
		selectedTabs.length,
		1,
		`Expected exactly 1 aria-selected="true" tab in ${tablistSelector}`
	);
	assert.equal(zeroTabStops[0].id, selectedTabs[0].id);

	const seenTabIds = new Set();
	const seenPanelIds = new Set();
	for (const tab of snapshot.tabs) {
		assert.ok(tab.id && !/\s/.test(tab.id), `Expected valid tab id, got "${tab.id}"`);
		assert.ok(!seenTabIds.has(tab.id), `Expected unique tab id, saw duplicate "${tab.id}"`);
		seenTabIds.add(tab.id);
		assert.ok(
			tab.panelId && !/\s/.test(tab.panelId),
			`Expected valid aria-controls on #${tab.id}, got "${tab.panelId}"`
		);
		assert.ok(
			!seenPanelIds.has(tab.panelId),
			`Expected unique panel id, saw duplicate "${tab.panelId}"`
		);
		seenPanelIds.add(tab.panelId);
		const matchingDomCounts = await page.evaluate(
			({ tabId, panelId }) => ({
				tabCount: document.querySelectorAll(`[id="${CSS.escape(tabId)}"]`).length,
				panelCount: document.querySelectorAll(`[id="${CSS.escape(panelId)}"]`).length
			}),
			{ tabId: tab.id, panelId: tab.panelId }
		);
		assert.equal(
			matchingDomCounts.tabCount,
			1,
			`Expected globally unique DOM id #${tab.id}, found ${matchingDomCounts.tabCount}`
		);
		assert.equal(
			matchingDomCounts.panelCount,
			1,
			`Expected globally unique DOM id #${tab.panelId}, found ${matchingDomCounts.panelCount}`
		);
		assert.equal(
			tab.panelExists,
			true,
			`Expected #${tab.id} aria-controls="#${tab.panelId}" to resolve to a mounted DOM element`
		);
		assert.equal(tab.panelRole, 'tabpanel');
		assert.equal(tab.panelLabelledby, tab.id);
		if (tab.ariaSelected === 'true') {
			assert.equal(tab.tabIndexAttr, '0');
			assert.equal(
				tab.panelHidden,
				false,
				`Expected active panel #${tab.panelId} not to be hidden`
			);
			assert.notEqual(tab.panelDisplay, 'none');
		} else {
			assert.equal(tab.tabIndexAttr, '-1');
			assert.equal(tab.panelHidden, true, `Expected inactive panel #${tab.panelId} to have hidden`);
			assert.equal(
				tab.panelDisplay,
				'none',
				`Expected inactive panel #${tab.panelId} computed display to be none`
			);
			assert.equal(
				tab.panelChildCount,
				0,
				`Expected inactive panel #${tab.panelId} not to mount child subtrees while hidden`
			);
		}
	}

	return snapshot;
}

/**
 * Exercises `ArrowRight`, `ArrowLeft`, `Home`, and `End` on a live `role="tablist"`
 * and asserts both DOM focus (`document.activeElement`) and `aria-selected` / `tabindex`
 * rove together with wrap-around.
 *
 * @param {import('playwright').Page} page
 * @param {string} tablistSelector
 * @param {string[]} expectedTabIds
 */
async function assertRovingKeyboardNavigation(page, tablistSelector, expectedTabIds) {
	const initial = await assertTabListContract(page, tablistSelector);
	assert.deepEqual(
		initial.tabs.map((tab) => tab.id),
		expectedTabIds
	);

	const activeStart = initial.tabs.find((tab) => tab.ariaSelected === 'true');
	assert.ok(activeStart);
	await page.locator(`[id="${activeStart.id}"]`).focus();

	await page.keyboard.press('Home');
	assert.equal(await page.evaluate(() => document.activeElement?.id), expectedTabIds[0]);
	await assertTabListContract(page, tablistSelector);

	await page.keyboard.press('ArrowRight');
	assert.equal(await page.evaluate(() => document.activeElement?.id), expectedTabIds[1]);
	await assertTabListContract(page, tablistSelector);

	await page.keyboard.press('End');
	const lastTabId = expectedTabIds[expectedTabIds.length - 1];
	assert.equal(await page.evaluate(() => document.activeElement?.id), lastTabId);
	await assertTabListContract(page, tablistSelector);

	// Wrap from last -> first via ArrowRight
	await page.keyboard.press('ArrowRight');
	assert.equal(await page.evaluate(() => document.activeElement?.id), expectedTabIds[0]);
	await assertTabListContract(page, tablistSelector);

	// Wrap from first -> last via ArrowLeft
	await page.keyboard.press('ArrowLeft');
	assert.equal(await page.evaluate(() => document.activeElement?.id), lastTabId);
	await assertTabListContract(page, tablistSelector);

	// Return to first via Home
	await page.keyboard.press('Home');
	assert.equal(await page.evaluate(() => document.activeElement?.id), expectedTabIds[0]);
	await assertTabListContract(page, tablistSelector);
}

test('Playwright verifies roving tablist keyboard navigation, persistent tabpanel shells, and lazy heavy-subtree mounting across all 5 studio tablists', async (t) => {
	const probeBrowser = await launchChromiumOrSkip(t);
	if (!probeBrowser) return;
	await probeBrowser.close();

	const saveScreenshots = process.env.SAVE_ROVING_TABLIST_SCREENSHOTS === '1';

	/**
	 * @param {string} url
	 * @param {(page: import('playwright').Page) => Promise<void>} fn
	 * @param {import('playwright').BrowserContextOptions} [contextOptions]
	 */
	const withStudioPage = async (
		url,
		fn,
		contextOptions = { viewport: { width: 1280, height: 900 } }
	) => {
		/** @type {unknown} */
		let bootError = null;
		for (let attempt = 0; attempt < 3; attempt++) {
			const browser = await launchChromiumOrSkip(t);
			if (!browser) return;
			const context = await browser.newContext(contextOptions);
			await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
			const page = await context.newPage();
			/** @type {string[]} */
			const pageErrors = [];
			let sawOutdatedOptimizeDep = false;
			page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
			page.on('response', (res) => {
				if (res.status() === 504) {
					sawOutdatedOptimizeDep = true;
				}
			});

			try {
				await page.goto(url, { waitUntil: 'domcontentloaded' });
				if (sawOutdatedOptimizeDep) {
					await sharedHarness.vite.waitForRequestsIdle?.();
					await context.close().catch(() => {});
					await browser.close().catch(() => {});
					continue;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
					timeout: 20_000
				});
			} catch (err) {
				bootError = err;
				await sharedHarness.vite.waitForRequestsIdle?.().catch?.(() => {});
				await context.close().catch(() => {});
				await browser.close().catch(() => {});
				continue;
			}

			try {
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				await fn(page);
				assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);
				return;
			} finally {
				await context.close().catch(() => {});
				await browser.close().catch(() => {});
			}
		}
		throw bootError;
	};

	const nestedPagesTablist = '[role="tablist"][aria-label="Website pages"]';

	// 1 & 2. Presence Studio unified workspace views + nested `Website pages` tablist
	const presenceFixtureId = sharedHarness.registerFixture(
		buildPresenceFixture({ initialView: 'profile' })
	);
	await withStudioPage(
		`${sharedHarness.origin}/__test/studio?shell=presence&id=${presenceFixtureId}`,
		async (page) => {
			const presenceWorkspaceTablist =
				'nav[aria-label="Public presence workspace"] [role="tablist"][aria-label="Public presence workspace views"]';
			const presenceInitial = await assertTabListContract(page, presenceWorkspaceTablist);
			assert.equal(
				presenceInitial.presentationGroupCount,
				3,
				'Expected role="presentation" visual layout wrappers inside unified Presence Studio tablist'
			);

			// Verify CoordinatePinPicker is mounted in active profile panel while GroupSiteDomainManager is NOT mounted yet
			assert.equal(await page.locator('#profile-latitude').count(), 1);
			assert.equal(await page.locator('#presence-panel-address .domain-purchase-panel').count(), 0);
			assert.equal(await page.locator('[data-testid="presence-publish-bar"]').isVisible(), true);

			// Verify single-stop Tab entry and exit on the unified 8-tab strip
			const tabBeforeFirstId = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Public presence workspace"]');
				if (!nav) return '';
				const focusables = Array.from(
					document.querySelectorAll(
						'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])'
					)
				).filter((el) => getComputedStyle(el).display !== 'none');
				const firstTab = nav.querySelector('[role="tab"][tabindex="0"]');
				const idx = firstTab ? focusables.indexOf(firstTab) : -1;
				const prev = idx > 0 ? /** @type {HTMLElement} */ (focusables[idx - 1]) : null;
				prev?.focus();
				return prev?.tagName || '';
			});
			assert.ok(tabBeforeFirstId, 'Expected a focusable control preceding Presence Studio tablist');
			await page.keyboard.press('Tab');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'presence-view-profile');
			await page.keyboard.press('Tab');
			const afterTabExitRole = await page.evaluate(
				() => document.activeElement?.getAttribute('role') || ''
			);
			assert.notEqual(
				afterTabExitRole,
				'tab',
				'Expected Tab from active tab to exit the tablist rather than stopping on inactive tabs'
			);

			await assertRovingKeyboardNavigation(page, presenceWorkspaceTablist, [
				'presence-view-profile',
				'presence-view-builder',
				'presence-view-quick',
				'presence-view-navigation',
				'presence-view-appearance',
				'presence-view-rides',
				'presence-view-address',
				'presence-view-more'
			]);

			// Navigate via keyboard to Web address (`presence-view-address`, index 6) and verify lazy swap:
			// CoordinatePinPicker unmounts from hidden profile shell, GroupSiteDomainManager mounts in address shell,
			// and sticky publish bar remains visible.
			await page.locator('#presence-view-profile').focus();
			for (let step = 0; step < 6; step++) {
				await page.keyboard.press('ArrowRight');
			}
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'presence-view-address');
			await assertTabListContract(page, presenceWorkspaceTablist);
			assert.equal(
				await page.locator('#profile-latitude').count(),
				0,
				'Expected CoordinatePinPicker subtree to stay unmounted when profile tabpanel is hidden'
			);
			assert.equal(await page.locator('#presence-panel-address .domain-purchase-panel').count(), 1);
			assert.equal(await page.locator('[data-testid="presence-publish-bar"]').isVisible(), true);

			if (saveScreenshots) {
				await page.screenshot({ path: '/tmp/presence-studio-unified-tablist.png' });
				await page.setViewportSize({ width: 375, height: 667 });
				await page.locator('nav[aria-label="Public presence workspace"]').scrollIntoViewIfNeeded();
				await page.screenshot({ path: '/tmp/presence-studio-mobile-375.png' });
				await page.setViewportSize({ width: 1280, height: 900 });
			}

			// 2. Presence Studio nested `Website pages` tablist inside `builder` view
			await page.locator('#presence-view-address').focus();
			for (let step = 0; step < 5; step++) {
				await page.keyboard.press('ArrowLeft');
			}
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'presence-view-builder');

			await page.getByRole('button', { name: 'Add page' }).click();
			const nestedSnapshot = await assertTabListContract(page, nestedPagesTablist);
			const nestedTabIds = nestedSnapshot.tabs.map((tab) => tab.id);
			assert.equal(nestedTabIds.length, 2);
			await assertRovingKeyboardNavigation(page, nestedPagesTablist, nestedTabIds);

			if (saveScreenshots) {
				await page.screenshot({ path: '/tmp/presence-studio-nested-pages-tablist.png' });
			}
		}
	);

	// 2b. Presence Studio Website pages collision-free IDs (`a/b` vs `a_2Fb`) before & after reordering
	const collidingPagesFixtureId = sharedHarness.registerFixture(
		buildPresenceFixture({
			initialView: 'builder',
			customSitePages: [
				createGroupSitePage({
					id: 'home',
					title: 'Home',
					nav_label: 'Home',
					is_home: true
				}),
				createGroupSitePage({
					id: 'a/b',
					title: 'Slash Page',
					nav_label: 'Slash Page',
					slug: 'slash-page'
				}),
				createGroupSitePage({
					id: 'a_2Fb',
					title: 'Encoded Page',
					nav_label: 'Encoded Page',
					slug: 'encoded-page'
				})
			]
		})
	);
	await withStudioPage(
		`${sharedHarness.origin}/__test/studio?shell=presence&id=${collidingPagesFixtureId}`,
		async (page) => {
			const beforeReorderSnapshot = await assertTabListContract(page, nestedPagesTablist);
			const beforeReorderTabIds = beforeReorderSnapshot.tabs.map((tab) => tab.id);
			assert.deepEqual(beforeReorderTabIds, [
				'presence-site-page-tab-home',
				'presence-site-page-tab-a_002fb',
				'presence-site-page-tab-a_005f2Fb'
			]);

			// Activate `a_2Fb` (`Encoded Page`) and verify its panel renders `Encoded Page`
			await page.locator('#presence-site-page-tab-a_005f2Fb').click();
			await assertTabListContract(page, nestedPagesTablist);
			assert.equal(
				await page.locator('#presence-site-page-panel-a_005f2Fb input').first().inputValue(),
				'Encoded Page'
			);

			// Reorder `a_2Fb` earlier (`[home, a_2Fb, a/b]`) and verify unique IDs + reciprocal ARIA wiring
			await page
				.locator('#presence-site-page-panel-a_005f2Fb')
				.getByRole('button', { name: /Move up.*Encoded Page/i })
				.click();
			const afterMoveEarlierSnapshot = await assertTabListContract(page, nestedPagesTablist);
			const afterMoveEarlierTabIds = afterMoveEarlierSnapshot.tabs.map((tab) => tab.id);
			assert.deepEqual(afterMoveEarlierTabIds, [
				'presence-site-page-tab-home',
				'presence-site-page-tab-a_005f2Fb',
				'presence-site-page-tab-a_002fb'
			]);
			assert.equal(
				afterMoveEarlierSnapshot.tabs[1].ariaSelected,
				'true',
				'Expected reordered Encoded Page tab to remain selected'
			);
			assert.equal(
				await page.locator('#presence-site-page-panel-a_005f2Fb input').first().inputValue(),
				'Encoded Page'
			);
			await assertRovingKeyboardNavigation(page, nestedPagesTablist, afterMoveEarlierTabIds);

			// Select `a_2Fb` again and move later (`[home, a/b, a_2Fb]`) and re-verify reciprocal ARIA wiring
			await page.locator('#presence-site-page-tab-a_005f2Fb').click();
			await page
				.locator('#presence-site-page-panel-a_005f2Fb')
				.getByRole('button', { name: /Move down.*Encoded Page/i })
				.click();
			const afterMoveLaterSnapshot = await assertTabListContract(page, nestedPagesTablist);
			assert.deepEqual(
				afterMoveLaterSnapshot.tabs.map((tab) => tab.id),
				beforeReorderTabIds
			);
		}
	);

	// 3. ArtworkStudioModal (`Studio controls mode`)
	await withStudioPage(`${sharedHarness.origin}/__test/studio?shell=artwork`, async (page) => {
		const artworkTablist = 'dialog[open] [role="tablist"][aria-label="Studio controls mode"]';
		await page.locator(artworkTablist).waitFor({ state: 'visible' });

		const artworkSnapshot = await assertTabListContract(page, artworkTablist);
		const artworkTabIds = artworkSnapshot.tabs.map((tab) => tab.id);
		assert.equal(artworkTabIds.length, 2);

		// In Quick mode, ArtworkStyleFields mood select is not mounted
		assert.equal(await page.locator('dialog[open] select[id$="-mood"]').count(), 0);

		// Keyboard regression: activating `Customize options` inside the unmounting Quick panel moves focus
		// into the newly mounted Advanced panel (`Style` select) instead of dropping focus to document.body
		const customizeBtn = page.locator('dialog[open]').getByRole('button', {
			name: 'Customize options'
		});
		await customizeBtn.focus();
		await page.keyboard.press('Enter');
		await assertTabListContract(page, artworkTablist);
		const afterCustomizeFocus = await page.evaluate(() => {
			const active = document.activeElement;
			const dialog = document.querySelector('dialog[open]');
			const advPanel = dialog?.querySelector('[id$="-panel-advanced"]');
			return {
				id: active?.id || '',
				tagName: active?.tagName || '',
				insideDialog: Boolean(dialog && active && dialog.contains(active)),
				insideAdvancedPanel: Boolean(advPanel && active && advPanel.contains(active))
			};
		});
		assert.equal(
			afterCustomizeFocus.insideDialog,
			true,
			'Expected focus to remain inside ArtworkStudioModal after activating Customize options'
		);
		assert.equal(
			afterCustomizeFocus.insideAdvancedPanel,
			true,
			'Expected focus to move into the newly mounted Advanced panel after activating Customize options'
		);
		assert.match(afterCustomizeFocus.id, /-adv-select$/);

		// Verify Shift+Tab from the focused Advanced panel first control lands on the Advanced tab
		await page.keyboard.press('Shift+Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.id), artworkTabIds[1]);

		// Switch back to Quick mode so roving keyboard test exercises initial Quick -> Advanced -> Quick
		await page.keyboard.press('ArrowLeft');
		assert.equal(await page.evaluate(() => document.activeElement?.id), artworkTabIds[0]);

		await assertRovingKeyboardNavigation(page, artworkTablist, artworkTabIds);

		// Switch to Advanced mode via ArrowRight and confirm ArtworkStyleFields mounts
		await page.locator(`[id="${artworkTabIds[0]}"]`).focus();
		await page.keyboard.press('ArrowRight');
		assert.equal(await page.evaluate(() => document.activeElement?.id), artworkTabIds[1]);
		await assertTabListContract(page, artworkTablist);
		assert.equal(await page.locator('dialog[open] select[id$="-mood"]').count(), 1);

		// Verify modal Tab / Shift+Tab focus trap wraps cleanly without landing on tabindex="-1" tabs
		const trapEnds = await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			if (!dialog) return null;
			const focusables = Array.from(
				dialog.querySelectorAll(
					'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'
				)
			).filter(
				(el) =>
					el instanceof HTMLElement &&
					!el.closest('[hidden]') &&
					(el.offsetParent !== null || el === document.activeElement)
			);
			const first = /** @type {HTMLElement | undefined} */ (focusables[0]);
			const last = /** @type {HTMLElement | undefined} */ (focusables[focusables.length - 1]);
			if (!first || !last) return null;
			first.dataset.trapBoundary = 'first';
			last.dataset.trapBoundary = 'last';
			last.focus();
			return { count: focusables.length };
		});
		assert.ok(trapEnds && trapEnds.count >= 3, 'Expected focusable elements inside open modal');
		await page.keyboard.press('Tab');
		assert.equal(
			await page.evaluate(
				() => /** @type {HTMLElement | null} */ (document.activeElement)?.dataset.trapBoundary
			),
			'first'
		);
		await page.keyboard.press('Shift+Tab');
		assert.equal(
			await page.evaluate(
				() => /** @type {HTMLElement | null} */ (document.activeElement)?.dataset.trapBoundary
			),
			'last'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/artwork-studio-modal-tablist.png' });
		}
	});

	// 4. Newsletter Studio (`email/+page.svelte`)
	const emailFixtureId = sharedHarness.registerFixture(buildEmailFixture());
	await withStudioPage(
		`${sharedHarness.origin}/__test/studio?shell=email&id=${emailFixtureId}`,
		async (page) => {
			const emailTablist =
				'nav[aria-label="Newsletter workspace"] [role="tablist"][aria-label="Newsletter workspace views"]';
			await assertTabListContract(page, emailTablist);

			// Lazy check: neither Email preview iframe nor Sender setup panel is mounted on initial `compose` view
			assert.equal(await page.locator('iframe[title="Email preview"]').count(), 0);
			assert.equal(await page.locator('#email-panel-senders #email-sender-setup-title').count(), 0);
			assert.equal(await page.locator('#email-panel-senders .domain-purchase-panel').count(), 0);

			await assertRovingKeyboardNavigation(page, emailTablist, [
				'email-view-compose',
				'email-view-review',
				'email-view-campaigns',
				'email-view-subscribers',
				'email-view-senders'
			]);

			// Activate `review` via ArrowRight -> Email preview iframe mounts; Sender setup panel still absent
			await page.locator('#email-view-compose').focus();
			await page.keyboard.press('ArrowRight');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'email-view-review');
			assert.equal(await page.locator('iframe[title="Email preview"]').count(), 1);
			assert.equal(await page.locator('#email-panel-senders #email-sender-setup-title').count(), 0);

			// Jump to `senders` via End -> Email preview iframe unmounts; Sender setup panel mounts without DomainPurchasePanel
			await page.keyboard.press('End');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'email-view-senders');
			assert.equal(await page.locator('iframe[title="Email preview"]').count(), 0);
			assert.equal(await page.locator('#email-panel-senders #email-sender-setup-title').count(), 1);
			assert.equal(await page.locator('#email-panel-senders .domain-purchase-panel').count(), 0);

			if (saveScreenshots) {
				await page.screenshot({ path: '/tmp/newsletter-studio-tablist.png' });
			}
		}
	);

	// 4b. Newsletter Studio mobile controls, #email-content-library dialog, Review fix links, above-the-fold canvas, and 44px targets
	await withStudioPage(
		`${sharedHarness.origin}/__test/studio?shell=email&theme=3fp&id=${emailFixtureId}`,
		async (page) => {
			// Verify desktop 1280x800: Not saved badge, canonical single actions, and canvas above the fold
			await page.setViewportSize({ width: 1280, height: 800 });
			await page.locator('#email-view-compose').click();
			const desktopAudit = await page.evaluate(() => {
				const badgeText = (
					document.querySelector('[data-testid="save-status-badge"]')?.textContent || ''
				).trim();
				const allButtons = Array.from(document.querySelectorAll('button')).map((btn) =>
					(btn.textContent || '').replace(/\s+/g, ' ').trim()
				);
				const canvas = document.getElementById('email-design-canvas');
				const canvasTop = canvas ? canvas.getBoundingClientRect().top : 9999;
				const stickyBottomBars = document.querySelectorAll('#email-panel-compose .sticky').length;
				return {
					badgeText,
					newEmailCount: allButtons.filter((label) => label === 'New email').length,
					saveDraftCount: allButtons.filter((label) => label === 'Save draft').length,
					reviewTabCount: allButtons.filter((label) => label === 'Review & send').length,
					duplicateReviewCount: allButtons.filter((label) => label === 'Review').length,
					canvasTop,
					stickyBottomBars
				};
			});
			assert.equal(desktopAudit.badgeText, 'Not saved');
			assert.equal(desktopAudit.newEmailCount, 1);
			assert.equal(desktopAudit.saveDraftCount, 1);
			assert.equal(desktopAudit.reviewTabCount, 1);
			assert.equal(desktopAudit.duplicateReviewCount, 0);
			assert.equal(desktopAudit.stickyBottomBars, 0);
			assert.ok(
				desktopAudit.canvasTop < 800,
				`Expected GroupEmailCanvas above the fold at 1280x800, got top=${desktopAudit.canvasTop}px`
			);
			if (saveScreenshots) {
				await page.screenshot({
					path: '/tmp/newsletter-studio-compose-desktop.png',
					animations: 'disabled'
				});
				await page.locator('#email-subject-input').fill('');
				await page.locator('#email-view-review').click();
				await page.locator('#email-send-review-title').waitFor({ state: 'visible' });
				await page.screenshot({
					path: '/tmp/newsletter-studio-review-desktop.png',
					animations: 'disabled'
				});
				await page.locator('#email-view-senders').click();
				await page.locator('#email-panel-senders').waitFor({ state: 'visible' });
				await page.screenshot({
					path: '/tmp/newsletter-studio-senders-desktop.png',
					animations: 'disabled'
				});
				await page.locator('#email-view-compose').click();
				await page.locator('#email-subject-input').fill('News from Southern Tier Bicycle Club');
			}

			for (const viewport of [
				{ width: 320, height: 568 },
				{ width: 375, height: 667 }
			]) {
				await page.setViewportSize(viewport);
				await page.locator('#email-view-compose').click();

				// Open the Template disclosure so starter purpose cards can be audited for opaque surfaces & 44px targets
				const templateToggle = page.locator(
					'#email-panel-compose button[aria-controls="email-setup-panel-template"]'
				);
				if ((await templateToggle.getAttribute('aria-expanded')) !== 'true') {
					await templateToggle.click();
				}

				const composeMobileAudit = await page.evaluate(() => {
					const docEl = document.documentElement;
					const addContentBtn = Array.from(
						document.querySelectorAll('#email-panel-compose button')
					).find(
						(btn) =>
							btn instanceof HTMLElement &&
							(btn.textContent || '').includes('Add content') &&
							window.getComputedStyle(btn).display !== 'none'
					);
					const fixedAddButtons = Array.from(document.querySelectorAll('button')).filter(
						(btn) =>
							(btn.textContent || '').includes('Add content') &&
							window.getComputedStyle(btn).position === 'fixed'
					);
					const purposeCards = Array.from(
						document.querySelectorAll('#email-setup-panel-template button.card')
					).filter(
						(btn) =>
							btn instanceof HTMLElement &&
							btn.getClientRects().length > 0 &&
							!btn.closest('#email-content-library, [aria-hidden]')
					);
					const purposeSurfaces = purposeCards.map((btn) => {
						const style = window.getComputedStyle(btn);
						return {
							bg: style.backgroundColor,
							paddingLeft: parseFloat(style.paddingLeft),
							paddingRight: parseFloat(style.paddingRight),
							height: btn.getBoundingClientRect().height
						};
					});
					return {
						scrollWidth: docEl.scrollWidth,
						clientWidth: docEl.clientWidth,
						addContentHeight: addContentBtn ? addContentBtn.getBoundingClientRect().height : 0,
						fixedAddCount: fixedAddButtons.length,
						purposeSurfaces
					};
				});

				assert.equal(
					composeMobileAudit.scrollWidth,
					composeMobileAudit.clientWidth,
					`Expected 0px horizontal overflow on manage/email at ${viewport.width}x${viewport.height}`
				);
				assert.ok(
					composeMobileAudit.addContentHeight >= 44,
					`Expected canvas Add content button height >= 44px, got ${composeMobileAudit.addContentHeight}px`
				);
				assert.equal(composeMobileAudit.fixedAddCount, 0);
				assert.ok(composeMobileAudit.purposeSurfaces.length >= 4);
				for (const surface of composeMobileAudit.purposeSurfaces) {
					assert.notEqual(surface.bg, 'rgba(0, 0, 0, 0)');
					assert.ok(surface.paddingLeft >= 10 && surface.paddingRight >= 10);
					assert.ok(surface.height >= 44);
				}

				await templateToggle.click();
			}

			// Open #email-content-library from canvas toolbar Add content button at 375x667 and verify bottom anchor, opaque surfaces, and root scroll lock
			const addContentButton = page
				.locator('#email-panel-compose')
				.getByRole('button', { name: 'Add content' });
			assert.equal(await addContentButton.getAttribute('aria-expanded'), 'false');
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');

			await addContentButton.click();
			await page.locator('#email-content-library[open]').waitFor({ state: 'visible' });

			const dialogAudit = await page.evaluate(() => {
				const dialog = document.getElementById('email-content-library');
				if (!(dialog instanceof HTMLElement)) return null;
				const rect = dialog.getBoundingClientRect();
				const style = window.getComputedStyle(dialog);
				const backdropStyle = window.getComputedStyle(dialog, '::backdrop');
				const tileButtons = Array.from(dialog.querySelectorAll('button.card'));
				const tileSurfaces = tileButtons.map((btn) => {
					const btnStyle = window.getComputedStyle(btn);
					return {
						bg: btnStyle.backgroundColor,
						paddingLeft: parseFloat(btnStyle.paddingLeft),
						height: btn.getBoundingClientRect().height
					};
				});
				const closeBtn = dialog.querySelector('button[aria-label="Close content library"]');
				return {
					top: rect.top,
					bottomGap: window.innerHeight - rect.bottom,
					bg: style.backgroundColor,
					overscrollBehaviorY: style.overscrollBehaviorY,
					borderTopWidth: style.borderTopWidth,
					backdropFilter: backdropStyle.backdropFilter,
					rootOverflow: document.documentElement.style.overflow,
					activeAriaLabel: document.activeElement?.getAttribute('aria-label') || '',
					closeHeight:
						closeBtn instanceof HTMLElement ? closeBtn.getBoundingClientRect().height : 0,
					tileSurfaces
				};
			});

			assert.ok(dialogAudit, 'Expected open #email-content-library dialog');
			assert.ok(
				dialogAudit.top > 40,
				`Expected bottom-anchored dialog top > 40px, got ${dialogAudit.top}px`
			);
			assert.ok(
				Math.abs(dialogAudit.bottomGap - 12) <= 2,
				`Expected dialog bottom anchored at 12px, got ${dialogAudit.bottomGap}px`
			);
			assert.notEqual(dialogAudit.bg, 'rgba(0, 0, 0, 0)');
			assert.equal(dialogAudit.overscrollBehaviorY, 'contain');
			assert.equal(dialogAudit.borderTopWidth, '4px');
			assert.equal(dialogAudit.backdropFilter, 'none');
			assert.equal(dialogAudit.rootOverflow, 'hidden');
			assert.equal(dialogAudit.activeAriaLabel, 'Close content library');
			assert.ok(dialogAudit.closeHeight >= 44);
			assert.ok(dialogAudit.tileSurfaces.length >= 6);
			for (const tile of dialogAudit.tileSurfaces) {
				assert.notEqual(tile.bg, 'rgba(0, 0, 0, 0)');
				assert.ok(tile.paddingLeft >= 10);
				assert.ok(tile.height >= 44);
			}

			if (saveScreenshots) {
				await page.screenshot({
					path: '/tmp/newsletter-studio-mobile-dialog.png',
					animations: 'disabled'
				});
			}

			// Escape closes #email-content-library, unlocks root scroll, and returns focus to Add content
			await page.keyboard.press('Escape');
			await page.locator('#email-content-library[open]').waitFor({ state: 'hidden' });
			await page.waitForFunction(
				() =>
					document.documentElement.style.overflow === '' &&
					(document.activeElement?.textContent || '').trim() === 'Add content',
				null,
				{ timeout: 5_000 }
			);
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
			assert.equal(await addContentButton.getAttribute('aria-expanded'), 'false');
			assert.equal(
				await page.evaluate(() => (document.activeElement?.textContent || '').trim()),
				'Add content'
			);

			// Backdrop click also closes #email-content-library, unlocks root scroll, and returns focus
			await addContentButton.click();
			await page.locator('#email-content-library[open]').waitFor({ state: 'visible' });
			await page.evaluate(() => {
				const dialog = document.getElementById('email-content-library');
				dialog?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
			});
			await page.locator('#email-content-library[open]').waitFor({ state: 'hidden' });
			await page.waitForFunction(
				() =>
					document.documentElement.style.overflow === '' &&
					(document.activeElement?.textContent || '').trim() === 'Add content',
				null,
				{ timeout: 5_000 }
			);
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
			assert.equal(
				await page.evaluate(() => (document.activeElement?.textContent || '').trim()),
				'Add content'
			);

			// Add Divider and Label (eyebrow) blocks and verify >= 44px height on all [data-email-block-id] buttons
			for (const blockTileLabel of ['Divider', 'Label']) {
				await addContentButton.click();
				await page.locator('#email-content-library[open]').waitFor({ state: 'visible' });
				await page
					.locator('#email-content-library[open] button.card', { hasText: blockTileLabel })
					.click();
				await page.locator('#email-content-library[open]').waitFor({ state: 'hidden' });
				await page.waitForFunction(() => document.documentElement.style.overflow === '', null, {
					timeout: 5_000
				});
				assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
				await page.getByRole('button', { name: 'Done' }).click();
			}

			const canvasBlockHeights = await page.evaluate(() =>
				Array.from(document.querySelectorAll('[data-email-block-id]')).map((el) => ({
					text: (el.textContent || '').trim(),
					height: el.getBoundingClientRect().height
				}))
			);
			assert.ok(canvasBlockHeights.some((item) => /Edit Divider block/i.test(item.text)));
			assert.ok(canvasBlockHeights.some((item) => /Worth knowing/i.test(item.text)));
			for (const block of canvasBlockHeights) {
				assert.ok(
					block.height >= 44,
					`Expected canvas block (${block.text}) height >= 44px, got ${block.height}px`
				);
			}

			// Clicking Review & send tab switches to review and compacts preview iframe to 240px on mobile
			await page.locator('#email-view-review').click();
			await page.locator('iframe[title="Email preview"]').waitFor({ state: 'visible' });
			if (saveScreenshots) {
				await page.screenshot({
					path: '/tmp/newsletter-studio-mobile-review.png',
					animations: 'disabled'
				});
			}

			const reviewMobileAudit = await page.evaluate(() => {
				const iframe = document.querySelector('iframe[title="Email preview"]');
				if (!(iframe instanceof HTMLElement)) return null;
				return {
					iframeHeight: iframe.getBoundingClientRect().height
				};
			});
			assert.deepEqual(reviewMobileAudit, {
				iframeHeight: 240
			});

			// Clearing Subject line creates a blocking issue with a clickable fix button that jumps to #email-subject-input; invoking Send now surfaces alert and focuses #email-send-review-title
			await page.locator('#email-view-compose').click();
			await page.getByLabel(/Subject line/i).fill('');
			await page.locator('#email-view-review').click();
			const fixSubjectBtn = page.locator('[data-readiness-fix="subject"]');
			await fixSubjectBtn.waitFor({ state: 'visible' });
			await fixSubjectBtn.click();
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'email-subject-input');

			await page.locator('#email-view-review').click();
			await page.getByRole('button', { name: 'Back to design' }).focus();
			await page.evaluate(() => {
				const sendBtn = Array.from(document.querySelectorAll('#email-panel-review button')).find(
					(btn) => (btn.textContent || '').includes('Send now to')
				);
				if (sendBtn instanceof HTMLButtonElement) {
					sendBtn.disabled = false;
					sendBtn.click();
				}
			});
			await page.locator('[role="alert"]').waitFor({ state: 'visible' });
			assert.equal(
				await page.evaluate(() => document.activeElement?.id),
				'email-send-review-title'
			);

			// RovingTabList keyboard navigation from #email-view-compose -> #email-view-review keeps focus on #email-view-review
			await page.locator('#email-view-compose').click();
			await page.locator('#email-view-compose').focus();
			await page.keyboard.press('ArrowRight');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'email-view-review');

			// Sender setup: Make default sender label has >= 44px touch height
			await page.locator('#email-view-senders').click();
			const senderDefaultLabelHeight = await page.evaluate(() => {
				const label = Array.from(document.querySelectorAll('#email-panel-senders label')).find(
					(el) => (el.textContent || '').includes('Make default sender')
				);
				return label instanceof HTMLElement ? label.getBoundingClientRect().height : 0;
			});
			assert.ok(
				senderDefaultLabelHeight >= 44,
				`Expected Make default sender label height >= 44px, got ${senderDefaultLabelHeight}px`
			);
			if (saveScreenshots) {
				await page.screenshot({
					path: '/tmp/newsletter-studio-mobile-senders.png',
					animations: 'disabled'
				});
			}
		},
		{ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true }
	);

	// 4c. Standalone GroupEmailCanvas renders in-flow toolbar Add content button < xl and cleans up overflow on unmount
	await withStudioPage(
		`${sharedHarness.origin}/__test/studio?shell=email-canvas-standalone&theme=3fp`,
		async (page) => {
			const toolbarAddBtn = page.getByRole('button', { name: 'Add content' });
			await toolbarAddBtn.waitFor({ state: 'visible' });
			assert.notEqual(
				await toolbarAddBtn.evaluate((el) => window.getComputedStyle(el).position),
				'fixed'
			);
			await toolbarAddBtn.click();
			await page.locator('#email-content-library[open]').waitFor({ state: 'visible' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

			await page.evaluate(() => /** @type {any} */ (window).__unmountStandaloneEmailCanvas());
			await page.locator('#email-content-library').waitFor({ state: 'detached' });
			assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
		},
		{ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true }
	);

	// 5. Membership management (`membership/+page.svelte`)
	const membershipFixtureId = sharedHarness.registerFixture(buildMembershipFixture());
	await withStudioPage(
		`${sharedHarness.origin}/__test/studio?shell=membership&id=${membershipFixtureId}`,
		async (page) => {
			const membershipTablist = '[role="tablist"][aria-label="Membership management views"]';
			await assertTabListContract(page, membershipTablist);
			await assertRovingKeyboardNavigation(page, membershipTablist, [
				'membership-tab-members',
				'membership-tab-program'
			]);

			// Verify atomic setup drafts in Program and Tiers surface the Unsaved badge and survive
			// ArrowLeft/ArrowRight roving switches across TabPanelShell unmount/remount cycles
			await page.locator('#membership-tab-members').focus();
			await page.keyboard.press('ArrowRight');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'membership-tab-program');
			assert.equal(await page.locator('#membership-panel-program').getAttribute('hidden'), null);
			assert.equal(await page.locator('#membership-panel-members').getAttribute('hidden'), '');
			assert.equal(await page.locator('[data-testid="unsaved-setup-tag"]').count(), 0);
			assert.equal(await page.locator('[data-testid="save-program-and-tiers"]').isDisabled(), true);
			assert.equal(
				await page
					.locator('.unified-save-bar')
					.evaluate((el) => window.getComputedStyle(el).position),
				'static'
			);

			await page
				.locator('input[aria-label="Tier name for Club Supporter"]')
				.fill('Sustaining Rider');
			assert.equal(await page.locator('[data-testid="unsaved-setup-tag"]').count(), 1);
			assert.equal(
				await page.locator('[data-testid="save-program-and-tiers"]').isDisabled(),
				false
			);

			await page.locator('#membership-tab-program').focus();
			await page.keyboard.press('ArrowLeft');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'membership-tab-members');
			assert.equal(await page.locator('#membership-panel-members').getAttribute('hidden'), null);
			assert.equal(await page.locator('#membership-panel-program').getAttribute('hidden'), '');
			assert.equal(await page.locator('[data-testid="unsaved-setup-tag"]').count(), 1);

			await page.keyboard.press('ArrowRight');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'membership-tab-program');
			assert.equal(
				await page.locator('input[aria-label="Tier name for Sustaining Rider"]').inputValue(),
				'Sustaining Rider'
			);
			assert.equal(
				await page.locator('[data-testid="save-program-and-tiers"]').isDisabled(),
				false
			);

			// Restore clean state so we can verify mobile email wrapping, 44px tel:/mailto: targets,
			// and dirty sticky save behavior from Program Options & Stage New Tier at 360x800 and 375x667
			await page
				.locator('input[aria-label="Tier name for Sustaining Rider"]')
				.fill('Club Supporter');
			assert.equal(await page.locator('[data-testid="save-program-and-tiers"]').isDisabled(), true);

			for (const viewport of [
				{ width: 360, height: 800 },
				{ width: 375, height: 667 }
			]) {
				await page.setViewportSize(viewport);
				await page.locator('#membership-tab-members').click();

				// Expand member row so both member and application tel:/mailto: links are mounted
				const memberHeader = page.locator('.member-row-header').first();
				if ((await memberHeader.getAttribute('aria-expanded')) !== 'true') {
					await memberHeader.click();
				}

				const membersMobileAudit = await page.evaluate(() => {
					const docEl = document.documentElement;
					const emailEl = document.querySelector('.application-email');
					const appCard = emailEl?.closest('.card');
					if (!(emailEl instanceof HTMLElement) || !(appCard instanceof HTMLElement)) {
						return null;
					}
					const emailRect = emailEl.getBoundingClientRect();
					const cardRect = appCard.getBoundingClientRect();
					const emailText = (emailEl.textContent || '').trim();
					const telHeights = Array.from(document.querySelectorAll('a[href^="tel:"]')).map(
						(el) => el.getBoundingClientRect().height
					);
					const mailHeights = Array.from(document.querySelectorAll('a[href^="mailto:"]')).map(
						(el) => el.getBoundingClientRect().height
					);
					return {
						scrollWidth: docEl.scrollWidth,
						clientWidth: docEl.clientWidth,
						emailLength: emailText.length,
						emailOverflowWrap: window.getComputedStyle(emailEl).overflowWrap,
						clippedPx: Math.max(
							0,
							emailRect.right - cardRect.right,
							cardRect.left - emailRect.left
						),
						telHeights,
						mailHeights
					};
				});
				assert.ok(membersMobileAudit, 'Expected .application-email inside .card');
				assert.equal(membersMobileAudit.emailLength, 56);
				assert.equal(membersMobileAudit.emailOverflowWrap, 'anywhere');
				assert.equal(
					membersMobileAudit.scrollWidth,
					membersMobileAudit.clientWidth,
					`Expected 0px horizontal overflow on manage/membership at ${viewport.width}x${viewport.height}`
				);
				assert.equal(
					membersMobileAudit.clippedPx,
					0,
					`Expected 0px .application-email clipping at ${viewport.width}x${viewport.height}`
				);
				assert.ok(membersMobileAudit.telHeights.length >= 2);
				for (const h of membersMobileAudit.telHeights) {
					assert.ok(h >= 44, `Expected tel: link height >= 44px, got ${h}px`);
				}
				for (const h of membersMobileAudit.mailHeights) {
					assert.ok(h >= 44, `Expected mailto: link height >= 44px, got ${h}px`);
				}

				// Switch to Program and Tiers and verify clean static -> dirty sticky from Program Options & Stage New Tier
				await page.locator('#membership-tab-program').click();
				await page.evaluate(() => window.scrollTo(0, 0));
				assert.equal(
					await page
						.locator('.unified-save-bar')
						.evaluate((el) => window.getComputedStyle(el).position),
					'static'
				);

				// Edit Program Options -> pins .unified-save-bar.dirty at bottom of viewport
				await page.locator('#setting-cta').fill('Join Ride Club');
				const programOptionsPin = await page.evaluate(() => {
					const bar = document.querySelector('.unified-save-bar.dirty');
					if (!(bar instanceof HTMLElement)) return null;
					const style = window.getComputedStyle(bar);
					const rect = bar.getBoundingClientRect();
					return {
						position: style.position,
						bottom: style.bottom,
						zIndex: style.zIndex,
						pinnedAtViewportBottom: Math.abs(rect.bottom - window.innerHeight) <= 1.5
					};
				});
				assert.deepEqual(programOptionsPin, {
					position: 'sticky',
					bottom: '0px',
					zIndex: '30',
					pinnedAtViewportBottom: true
				});

				// Reset Program Options to clean, then edit Stage New Tier -> also pins .unified-save-bar.dirty
				await page.locator('#setting-cta').fill('Join Club');
				assert.equal(
					await page
						.locator('.unified-save-bar')
						.evaluate((el) => window.getComputedStyle(el).position),
					'static'
				);

				await page.evaluate(() => window.scrollTo(0, 0));
				await page.locator('input[aria-label="New tier name"]').fill('Trail Patron');
				const stageNewTierPin = await page.evaluate(() => {
					const bar = document.querySelector('.unified-save-bar.dirty');
					if (!(bar instanceof HTMLElement)) return null;
					const rect = bar.getBoundingClientRect();
					return Math.abs(rect.bottom - window.innerHeight) <= 1.5;
				});
				assert.equal(stageNewTierPin, true);

				// Public mode collapses Custom Questions until switched to Private
				assert.equal(
					await page.locator('[data-testid="manage-custom-questions-collapsed"]').count(),
					1
				);
				await page.locator('#setting-access').selectOption('private_request');

				// Scroll to Stage Custom Question & GroupStripePaymentCard and verify neither is covered
				const bottomClearance = await page.evaluate(() => {
					const newQuestionInput = document.getElementById('new-question-label');
					const stripeCard = document.querySelector('[data-testid="group-stripe-payment-card"]');
					const bar = document.querySelector('.unified-save-bar.dirty');
					if (
						!(newQuestionInput instanceof HTMLElement) ||
						!(stripeCard instanceof HTMLElement) ||
						!(bar instanceof HTMLElement)
					) {
						return null;
					}
					const scrollMarginBottom = window.getComputedStyle(newQuestionInput).scrollMarginBottom;
					newQuestionInput.scrollIntoView({ block: 'end' });
					const qRect = newQuestionInput.getBoundingClientRect();
					const barRectAtQuestion = bar.getBoundingClientRect();
					const questionClear = qRect.bottom <= barRectAtQuestion.top + 0.5;

					window.scrollTo(0, document.documentElement.scrollHeight);
					const stripeRect = stripeCard.getBoundingClientRect();
					const barRectAtBottom = bar.getBoundingClientRect();
					const stripeClear = stripeRect.bottom <= barRectAtBottom.top + 0.5;

					return {
						scrollMarginBottom,
						questionClear,
						stripeClear,
						scrollWidth: document.documentElement.scrollWidth,
						clientWidth: document.documentElement.clientWidth
					};
				});
				assert.deepEqual(bottomClearance, {
					scrollMarginBottom: '112px',
					questionClear: true,
					stripeClear: true,
					scrollWidth: viewport.width,
					clientWidth: viewport.width
				});

				// Reset Stage New Tier and access mode for next viewport iteration
				await page.locator('input[aria-label="New tier name"]').fill('');
				await page.locator('#setting-access').selectOption('public');
			}

			await page.setViewportSize({ width: 1280, height: 900 });
			await page.locator('#membership-tab-program').focus();
			await page.keyboard.press('Home');
			assert.equal(await page.evaluate(() => document.activeElement?.id), 'membership-tab-members');

			if (saveScreenshots) {
				await page.waitForTimeout(250);
				await page.screenshot({ path: '/tmp/membership-manage-tablist.png' });
			}
		}
	);

	// 6. Disabled selected tab fallback, Tab entry, arrow wrapping, and vertical orientation
	await withStudioPage(`${sharedHarness.origin}/__test/studio?shell=primitives`, async (page) => {
		const dynamicHorizontalSelector = '[role="tablist"][aria-label="Dynamic horizontal tabs"]';
		const verticalSelector = '[role="tablist"][aria-label="Vertical studio sections"]';

		await assertTabListContract(page, dynamicHorizontalSelector);
		await assertTabListContract(page, verticalSelector);

		// Horizontal tablist ignores ArrowUp/ArrowDown
		await page.locator('#dyn-tab-alpha').focus();
		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-alpha');
		await page.keyboard.press('ArrowUp');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-alpha');

		// Select `beta`, then disable `beta` from external button -> selects enabled fallback `gamma`
		// and preserves a single usable Tab stop
		await page.locator('#dyn-tab-beta').click();
		assert.equal(await page.locator('#dyn-tab-beta').getAttribute('aria-selected'), 'true');
		await page.locator('#toggle-disable-beta').click();

		assert.equal(await page.locator('#dyn-tab-beta').isDisabled(), true);
		assert.equal(await page.locator('#dyn-tab-beta').getAttribute('aria-selected'), 'false');
		assert.equal(await page.locator('#dyn-tab-beta').getAttribute('tabindex'), '-1');
		assert.equal(await page.locator('#dyn-tab-gamma').getAttribute('aria-selected'), 'true');
		assert.equal(await page.locator('#dyn-tab-gamma').getAttribute('tabindex'), '0');
		assert.equal(await page.locator('#dyn-tab-alpha').getAttribute('tabindex'), '-1');
		assert.equal(await page.locator('#dyn-panel-gamma').isVisible(), true);
		assert.equal(await page.locator('#dyn-panel-beta').isHidden(), true);

		// Verify Tab entry from before the tablist lands on the enabled fallback tab (`gamma`)
		// and Tab again exits into the active panel
		await page.locator('#before-dynamic-tablist').focus();
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-gamma');
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-gamma-action');

		// Verify ArrowRight / ArrowLeft / Home / End wrap across enabled tabs (`alpha` <-> `gamma`), skipping disabled `beta`
		await page.locator('#dyn-tab-gamma').focus();
		await page.keyboard.press('ArrowRight');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-alpha');
		await page.keyboard.press('ArrowRight');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-gamma');
		await page.keyboard.press('ArrowLeft');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-alpha');
		await page.keyboard.press('ArrowLeft');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-gamma');
		await page.keyboard.press('Home');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-alpha');
		await page.keyboard.press('End');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-gamma');

		// Re-enable `beta`, focus `beta` directly, and disable `beta` while focused -> DOM focus moves to `gamma`
		await page.locator('#toggle-disable-beta').click();
		await page.locator('#dyn-tab-beta').click();
		await page.locator('#dyn-tab-beta').focus();
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'dyn-tab-beta');
		await page.evaluate(() => /** @type {any} */ (window).__setDynamicTabDisabled('beta', true));
		await page.waitForFunction(() => document.activeElement?.id === 'dyn-tab-gamma');
		assert.equal(await page.locator('#dyn-tab-gamma').getAttribute('aria-selected'), 'true');

		// Verify vertical RovingTabList (`aria-orientation="vertical"`) handles ArrowDown/ArrowUp/Home/End and ignores ArrowLeft/ArrowRight
		assert.equal(await page.locator(verticalSelector).getAttribute('aria-orientation'), 'vertical');
		await page.locator('#vert-tab-overview').focus();
		await page.keyboard.press('ArrowRight');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-overview');
		await page.keyboard.press('ArrowLeft');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-overview');

		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-details');
		await assertTabListContract(page, verticalSelector);

		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-history');
		await assertTabListContract(page, verticalSelector);

		// Wrap bottom -> top via ArrowDown
		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-overview');
		await assertTabListContract(page, verticalSelector);

		// Wrap top -> bottom via ArrowUp
		await page.keyboard.press('ArrowUp');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-history');
		await assertTabListContract(page, verticalSelector);

		await page.keyboard.press('Home');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-overview');
		await page.keyboard.press('End');
		assert.equal(await page.evaluate(() => document.activeElement?.id), 'vert-tab-history');
	});
});
