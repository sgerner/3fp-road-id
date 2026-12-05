import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
	GROUP_TAX_NOTICE,
	MAIN_ORG_DONATION_ACCOUNT_ID,
	MAIN_ORG_EIN,
	MAIN_ORG_TAX_NOTICE,
	isFlagshipGroupSlug,
	resolveDonateAgainHref
} from '#lib/donations/constants.js';
import { buildThreeFeetPleaseSite } from '#lib/microsites/threeFeetPlease.js';
import { deriveMicrositeCapabilities } from '#lib/microsites/capabilities.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/donate'),
	data: {}
};

/** @type {Record<string, any>} */
const mockRuntime = {
	env: {
		PUBLIC_URL_BASE: 'https://3fp.org',
		STRIPE_PUBLISHABLE_KEY: 'pk_test_flagship',
		STRIPE_SECRET_KEY: 'sk_test_flagship',
		SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
		EMAIL_API_SECRET: 'email-secret'
	},
	session: { accessToken: null, user: null },
	serviceSupabase: null,
	requestSupabase: null,
	assetsReadClient: null,
	assetBuckets: [],
	stripeClient: null
};

globalThis.__FLAGSHIP_TEST_PAGE_STATE__ = mockPageState;
globalThis.__FLAGSHIP_TEST_RUNTIME__ = mockRuntime;

const VIRTUAL_APP_STATE = 'virtual:flagship-app-state';
const VIRTUAL_APP_NAVIGATION = 'virtual:flagship-app-navigation';
const VIRTUAL_APP_ENV_PRIVATE = 'virtual:flagship-app-env-private';
const VIRTUAL_APP_ENV_PUBLIC = 'virtual:flagship-app-env-public';
const VIRTUAL_APP_ENVIRONMENT = 'virtual:flagship-app-environment';
const VIRTUAL_SUPABASE_CLIENT = 'virtual:flagship-supabase-client';
const VIRTUAL_SESSION = 'virtual:flagship-session';
const VIRTUAL_STRIPE = 'virtual:flagship-stripe';
const VIRTUAL_GROUP_ASSETS = 'virtual:flagship-group-assets';
const VIRTUAL_LAZY_IMAGE = 'virtual:flagship-lazy-image';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/state') {
			return { url: VIRTUAL_APP_STATE, shortCircuit: true };
		}
		if (specifier === '$app/navigation') {
			return { url: VIRTUAL_APP_NAVIGATION, shortCircuit: true };
		}
		if (specifier === '$app/env/private' || specifier === '$env/dynamic/private') {
			return { url: VIRTUAL_APP_ENV_PRIVATE, shortCircuit: true };
		}
		if (specifier === '$app/env/public' || specifier === '$env/dynamic/public') {
			return { url: VIRTUAL_APP_ENV_PUBLIC, shortCircuit: true };
		}
		if (specifier === '$app/environment') {
			return { url: VIRTUAL_APP_ENVIRONMENT, shortCircuit: true };
		}
		if (specifier === '#lib/server/supabaseClient') {
			return { url: VIRTUAL_SUPABASE_CLIENT, shortCircuit: true };
		}
		if (specifier === '#lib/server/session') {
			return { url: VIRTUAL_SESSION, shortCircuit: true };
		}
		if (specifier === '#lib/server/stripe') {
			return { url: VIRTUAL_STRIPE, shortCircuit: true };
		}
		if (specifier === '#lib/server/groupAssets') {
			return { url: VIRTUAL_GROUP_ASSETS, shortCircuit: true };
		}
		if (specifier === '#lib/media/lazyImage') {
			return { url: VIRTUAL_LAZY_IMAGE, shortCircuit: true };
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
				const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file://')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
				const candidate = path.resolve(parentDir, `${specifier}${ext}`);
				if (fs.existsSync(candidate)) {
					return {
						url: pathToFileURL(candidate).href,
						shortCircuit: true
					};
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === VIRTUAL_APP_STATE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__FLAGSHIP_TEST_PAGE_STATE__;'
			};
		}
		if (url === VIRTUAL_APP_NAVIGATION) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export async function goto() {}
					export async function invalidate() {}
					export async function invalidateAll() {}
					export async function refreshAll() {}
					export function pushState() {}
					export function replaceState() {}
				`
			};
		}
		if (url === VIRTUAL_APP_ENV_PRIVATE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const STRIPE_PUBLISHABLE_KEY = 'pk_test_flagship';
					export const STRIPE_SECRET_KEY = 'sk_test_flagship';
					export const SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
					export const EMAIL_API_SECRET = 'email-secret';
					export const env = {
						PUBLIC_URL_BASE: 'https://3fp.org',
						STRIPE_PUBLISHABLE_KEY: 'pk_test_flagship',
						STRIPE_SECRET_KEY: 'sk_test_flagship',
						SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
						EMAIL_API_SECRET: 'email-secret'
					};
				`
			};
		}
		if (url === VIRTUAL_APP_ENV_PUBLIC) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
					export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
					export const env = {
						PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
						PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
					};
				`
			};
		}
		if (url === VIRTUAL_APP_ENVIRONMENT) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const browser = false;
					export const dev = false;
					export const building = false;
					export const version = 'test';
				`
			};
		}
		if (url === VIRTUAL_SUPABASE_CLIENT) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function createServiceSupabaseClient() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.serviceSupabase;
					}
					export function createRequestSupabaseClient() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.requestSupabase;
					}
				`
			};
		}
		if (url === VIRTUAL_SESSION) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export async function resolveVerifiedSession() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.session;
					}
				`
			};
		}
		if (url === VIRTUAL_STRIPE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function getStripeClient() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.stripeClient;
					}
					export function resolvePublicBaseUrl() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.env.PUBLIC_URL_BASE;
					}
					export function resolveStripePublishableKey() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.env.STRIPE_PUBLISHABLE_KEY;
					}
					export function getStripePublishableKey() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.env.STRIPE_PUBLISHABLE_KEY;
					}
					export function createSignedConnectState(payload) {
						return JSON.stringify(payload);
					}
					export function verifySignedConnectState(token) {
						return JSON.parse(token);
					}
				`
			};
		}
		if (url === VIRTUAL_GROUP_ASSETS) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function getGroupAssetsReadClient() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.assetsReadClient;
					}
					export async function listGroupAssetBuckets() {
						return globalThis.__FLAGSHIP_TEST_RUNTIME__.assetBuckets;
					}
				`
			};
		}
		if (url === VIRTUAL_LAZY_IMAGE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const LAZY_IMAGE_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
					export function lazyImage() {
						return { destroy() {} };
					}
				`
			};
		}
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const {
	buildDonatePathForRecipient,
	buildDonateSuccessPathForRecipient,
	buildDonorEmailContent,
	createDonationCheckout,
	createDonationPaymentIntent,
	finalizeDonationByPaymentIntentId,
	getDonationRecipient,
	resolveRecipientEmails
} = await import('./donations.js');
const { loadGroupMicrosite } = await import('./groupSites.js');
const { load: loadDonatePage } = /** @type {any} */ (
	await import('../../routes/donate/+page.server.js')
);
const { load: loadGroupDonatePage } = /** @type {any} */ (
	await import('../../routes/groups/[slug]/donate/+page.server.js')
);
const { load: loadDonateSuccessPage } = /** @type {any} */ (
	await import('../../routes/donate/success/+page.server.js')
);
const { load: loadGroupAssetsPage } = /** @type {any} */ (
	await import('../../routes/groups/[slug]/assets/+page.server.js')
);
const { default: DonatePage } = await import('../../routes/donate/+page.svelte');
const { default: DonateSuccessPage } = await import('../../routes/donate/success/+page.svelte');
const { default: MicrositePage } = await import('../../routes/[siteSlug]/+page.svelte');
const { default: MicrositeJoinPage } = await import('../../routes/[siteSlug]/join/+page.svelte');
const { default: GroupAssetsPage } = await import('../../routes/groups/[slug]/assets/+page.svelte');

/**
 * Minimal chainable in-memory Supabase mock for unit/loader tests.
 *
 * @param {Record<string, any[]>} initialTables
 */
function createMockSupabase(initialTables = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {};
	for (const [name, rows] of Object.entries(initialTables)) {
		tables[name] = rows.map((row) => ({ ...row }));
	}

	function matchesFilters(row, filters) {
		for (const filter of filters) {
			if (filter.type === 'eq' && row?.[filter.column] !== filter.value) return false;
			if (filter.type === 'is' && row?.[filter.column] !== filter.value) return false;
			if (filter.type === 'in' && !filter.values.includes(row?.[filter.column])) return false;
			if (filter.type === 'or') {
				const clauses = String(filter.clause || '')
					.split(',')
					.map((entry) => entry.trim())
					.filter(Boolean);
				const anyMatch = clauses.some((clause) => {
					const eqMatch = clause.match(/^([^.]+)\.eq\.(.+)$/);
					if (eqMatch) {
						return String(row?.[eqMatch[1]] ?? '') === eqMatch[2];
					}
					const ilikeMatch = clause.match(/^([^.]+)\.ilike\.(.+)$/);
					if (ilikeMatch) {
						return String(row?.[ilikeMatch[1]] ?? '').toLowerCase() === ilikeMatch[2].toLowerCase();
					}
					return false;
				});
				if (!anyMatch) return false;
			}
		}
		return true;
	}

	return {
		tables,
		from(tableName) {
			if (!tables[tableName]) tables[tableName] = [];
			/** @type {any[]} */
			const filters = [];
			let operation = 'select';
			/** @type {any} */
			let payload = null;
			let selectOptions = null;
			let rowLimit = Infinity;

			const builder = {
				select(_columns = '*', options = null) {
					selectOptions = options;
					return builder;
				},
				insert(values) {
					operation = 'insert';
					payload = Array.isArray(values) ? values : [values];
					return builder;
				},
				update(values) {
					operation = 'update';
					payload = values;
					return builder;
				},
				eq(column, value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				is(column, value) {
					filters.push({ type: 'is', column, value });
					return builder;
				},
				in(column, values) {
					filters.push({ type: 'in', column, values });
					return builder;
				},
				or(clause) {
					filters.push({ type: 'or', clause });
					return builder;
				},
				order() {
					return builder;
				},
				limit(count) {
					rowLimit = count;
					return builder;
				},
				async maybeSingle() {
					const result = await builder.execute();
					if (result.error) return result;
					const rows = Array.isArray(result.data) ? result.data : [];
					return { data: rows[0] ?? null, error: null };
				},
				async execute() {
					const table = tables[tableName];
					if (operation === 'insert') {
						const inserted = payload.map((item, idx) => ({
							id: item.id ?? `${tableName}-${table.length + idx + 1}`,
							...item
						}));
						table.push(...inserted);
						return { data: inserted, error: null };
					}
					if (operation === 'update') {
						const updated = [];
						for (const row of table) {
							if (matchesFilters(row, filters)) {
								Object.assign(row, payload);
								updated.push({ ...row });
							}
						}
						return { data: updated, error: null };
					}
					const matched = table.filter((row) => matchesFilters(row, filters)).slice(0, rowLimit);
					if (selectOptions?.count === 'exact' && selectOptions?.head) {
						return { data: null, count: matched.length, error: null };
					}
					return { data: matched.map((row) => ({ ...row })), count: matched.length, error: null };
				},
				then(onFulfilled, onRejected) {
					return builder.execute().then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

function parseAnchors(html) {
	return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]*)"/)?.[1] ?? '',
		text: inner
			.replace(/<!--[\s\S]*?-->/g, '')
			.replace(/<[^>]+>/g, '')
			.replace(/\s+/g, ' ')
			.trim()
	}));
}

test('flagship constants and URL builders map 3-feet-please to canonical /donate and /donate/success', () => {
	assert.equal(isFlagshipGroupSlug('3-feet-please'), true);
	assert.equal(isFlagshipGroupSlug('  3-Feet-Please '), true);
	assert.equal(isFlagshipGroupSlug('tempe-bicycle-action-group'), false);

	assert.equal(resolveDonateAgainHref(''), '/donate');
	assert.equal(resolveDonateAgainHref('3-feet-please'), '/donate');
	assert.equal(resolveDonateAgainHref('  3-Feet-Please  '), '/donate');
	assert.equal(
		resolveDonateAgainHref('tempe-bicycle-action-group'),
		'/groups/tempe-bicycle-action-group/donate'
	);

	assert.equal(
		buildDonatePathForRecipient({ type: 'group', group: { slug: '3-feet-please' } }, 'canceled=1'),
		'/donate?canceled=1'
	);
	assert.equal(
		buildDonateSuccessPathForRecipient({ type: 'group', group: { slug: '3-feet-please' } }),
		'/donate/success'
	);
	assert.equal(
		buildDonateSuccessPathForRecipient({
			type: 'group',
			group: { slug: 'tempe-bicycle-action-group' }
		}),
		'/donate/success?group=tempe-bicycle-action-group'
	);
});

test('flagship microsite /3feetplease/join and /3feetplease/get-involved omit hidden group input, show 501(c)(3) + EIN 99-3658890 + block.body, and link volunteer CTA to /volunteer', async () => {
	const db = createMockSupabase({
		groups: [
			{
				id: 'group-flagship',
				slug: '3-feet-please',
				microsite_slug: '3feetplease',
				name: '3 Feet Please',
				is_published: false,
				public_contact_email: 'hi@3fp.org',
				website_url: 'https://3fp.org'
			},
			{
				id: 'group-tbag',
				slug: 'tempe-bicycle-action-group',
				microsite_slug: 'biketempe',
				name: 'Tempe Bicycle Action Group',
				is_published: true,
				public_contact_email: 'info@biketempe.org'
			}
		],
		group_site_configs: [],
		donation_accounts: [
			{
				id: MAIN_ORG_DONATION_ACCOUNT_ID,
				recipient_type: 'organization',
				group_id: null,
				stripe_account_id: 'acct_main_3fp',
				charges_enabled: true
			},
			{
				id: 'group:group-tbag',
				recipient_type: 'group',
				group_id: 'group-tbag',
				stripe_account_id: 'acct_tbag',
				charges_enabled: true
			}
		],
		group_members: [
			{ group_id: 'group-flagship', user_id: 'admin-1', role: 'owner' },
			{ group_id: 'group-tbag', user_id: 'owner-tbag', role: 'owner' }
		]
	});

	const fetchStub = async () => new Response(JSON.stringify({ data: [] }), { status: 200 });

	const flagshipGetInvolvedSite = await loadGroupMicrosite({
		siteSlug: '3feetplease',
		fetch: fetchStub,
		url: new URL('https://3fp.org/3feetplease/get-involved'),
		publicPathname: '/3feetplease/get-involved',
		isHostMounted: false,
		supabaseClient: db
	});
	assert.ok(flagshipGetInvolvedSite);
	assert.equal(flagshipGetInvolvedSite.donationEnabled, true);
	assert.equal(flagshipGetInvolvedSite.donationUrl, '/donate');

	const tbagSite = await loadGroupMicrosite({
		siteSlug: 'biketempe',
		fetch: fetchStub,
		url: new URL('https://3fp.org/biketempe'),
		publicPathname: '/biketempe',
		isHostMounted: false,
		supabaseClient: db
	});
	assert.ok(tbagSite);
	assert.equal(tbagSite.donationUrl, '/donate?group=tempe-bicycle-action-group');

	// Render /3feetplease/join
	mockPageState.url = new URL('https://3fp.org/3feetplease/join');
	const joinRender = render(MicrositeJoinPage, {
		props: { data: { site: flagshipGetInvolvedSite } }
	});
	assert.match(joinRender.body, /<form[^>]*method="GET"[^>]*action="\/donate"/);
	assert.doesNotMatch(joinRender.body, /name="group"/);
	assert.match(joinRender.body, /501\(c\)\(3\) Nonprofit/);
	assert.match(joinRender.body, new RegExp(`EIN ${MAIN_ORG_EIN}`));

	// Render chapter /biketempe/join for comparison: keeps hidden group input
	mockPageState.url = new URL('https://3fp.org/biketempe/join');
	const chapterJoinRender = render(MicrositeJoinPage, {
		props: { data: { site: tbagSite } }
	});
	assert.match(
		chapterJoinRender.body,
		/<input[^>]*type="hidden"[^>]*name="group"[^>]*value="tempe-bicycle-action-group"/
	);

	// Render /3feetplease/get-involved
	const flagshipConfig = buildThreeFeetPleaseSite({ group: flagshipGetInvolvedSite.group });
	const getInvolvedPage = flagshipConfig.site_pages.find((p) => p.slug === 'get-involved');
	assert.ok(getInvolvedPage);
	mockPageState.url = new URL('https://3fp.org/3feetplease/get-involved');
	const getInvolvedRender = render(MicrositePage, {
		props: {
			data: {
				site: flagshipGetInvolvedSite,
				currentPage: getInvolvedPage
			}
		}
	});
	assert.match(getInvolvedRender.body, /<form[^>]*method="GET"[^>]*action="\/donate"/);
	assert.doesNotMatch(getInvolvedRender.body, /name="group"/);
	assert.match(getInvolvedRender.body, /501\(c\)\(3\) Nonprofit/);
	assert.match(getInvolvedRender.body, new RegExp(`EIN ${MAIN_ORG_EIN}`));
	assert.match(
		getInvolvedRender.body,
		/Donations to CycleSafe Coalition support the 3 Feet Please mission and are tax-deductible to the extent allowed by law\./
	);

	const getInvolvedAnchors = parseAnchors(getInvolvedRender.body);
	assert.ok(
		getInvolvedAnchors.some((anchor) => anchor.href === '/volunteer'),
		'expected volunteer button on /3feetplease/get-involved to link to /volunteer'
	);
	assert.equal(
		getInvolvedAnchors.some(
			(anchor) =>
				anchor.href.startsWith('/groups/3-feet-please') ||
				anchor.href.startsWith('/volunteer/groups/3-feet-please')
		),
		false,
		'expected zero unpublished /groups/3-feet-please or /volunteer/groups/3-feet-please links'
	);
});

test('unpublished microsite events block routes news, rides, and volunteer links to live routes', () => {
	const unpublishedEventSite = {
		basePath: '/draftclub',
		group: {
			id: 'group-draft',
			slug: 'draft-club',
			name: 'Draft Club',
			is_published: false
		},
		siteConfig: {
			site_title: 'Draft Club',
			site_pages: [
				{
					id: 'home',
					is_home: true,
					slug: '',
					blocks: [
						{ id: 'hero-1', type: 'hero', visible: true },
						{ id: 'events-1', type: 'events', visible: true, title: 'Upcoming' }
					]
				}
			]
		},
		trust: { isClaimed: true, ownerCount: 1 },
		rides: [
			{
				id: 'ride-1',
				slug: 'sunrise-spin',
				title: 'Sunrise Spin',
				nextOccurrenceStart: '2026-06-01T14:00:00Z'
			}
		],
		volunteerEvents: [
			{
				id: 'vol-1',
				slug: 'crosswalk-paint',
				title: 'Crosswalk Paint',
				event_start: '2026-06-02T16:00:00Z'
			}
		],
		newsPosts: [
			{
				id: 'news-1',
				slug: 'spring-update',
				title: 'Spring Update',
				published_at: '2026-05-20T12:00:00Z',
				preview_text: 'Latest route notes.'
			}
		],
		storyParagraphs: [],
		taxonomy: { audiences: [], disciplines: [], skills: [] }
	};
	unpublishedEventSite.capabilities = deriveMicrositeCapabilities(unpublishedEventSite);

	mockPageState.url = new URL('https://3fp.org/draftclub');
	const rendered = render(MicrositePage, {
		props: {
			data: {
				site: unpublishedEventSite,
				currentPage: unpublishedEventSite.siteConfig.site_pages[0]
			}
		}
	});
	const anchors = parseAnchors(rendered.body);
	assert.ok(anchors.some((a) => a.href === '/draftclub/updates' && /All updates/i.test(a.text)));
	assert.ok(
		anchors.some(
			(a) => a.href === '/draftclub/updates?open=spring-update' && /Spring Update/i.test(a.text)
		)
	);
	assert.ok(
		anchors.some((a) => a.href === '/volunteer' && /Volunteer opportunities/i.test(a.text))
	);
	assert.ok(anchors.some((a) => a.href === '/ride' && /View all rides/i.test(a.text)));
	assert.equal(
		anchors.some(
			(a) =>
				a.href.startsWith('/groups/draft-club') || a.href.startsWith('/volunteer/groups/draft-club')
		),
		false
	);
});

test('GET /donate?group=3-feet-please&amount=25 resolves to main, renders EIN 99-3658890 + MAIN_ORG_TAX_NOTICE, emails MAIN_ORG_TAX_NOTICE, notifies admins, and returns /donate/success', async () => {
	const db = createMockSupabase({
		donation_accounts: [
			{
				id: MAIN_ORG_DONATION_ACCOUNT_ID,
				recipient_type: 'organization',
				group_id: null,
				display_name: '3 Feet Please',
				stripe_account_id: 'acct_shared_3fp',
				charges_enabled: true,
				payouts_enabled: true
			}
		],
		groups: [
			{
				id: 'group-flagship',
				slug: '3-feet-please',
				name: '3 Feet Please',
				is_published: false,
				public_contact_email: 'hi@3fp.org'
			},
			{
				id: 'group-unpublished',
				slug: 'secret-draft-group',
				name: 'Secret Draft Group',
				is_published: false
			}
		],
		profiles: [
			{ user_id: 'admin-1', email: 'board@3fp.org', admin: true },
			{ user_id: 'member-1', email: 'rider@example.org', admin: false }
		],
		donations: []
	});

	mockRuntime.serviceSupabase = db;
	mockRuntime.requestSupabase = db;
	mockRuntime.session = { accessToken: 'tok-admin', user: { id: 'admin-1' } };

	const loadData = await loadDonatePage({
		url: new URL('https://3fp.org/donate?group=3-feet-please&amount=25'),
		cookies: {}
	});

	assert.equal(loadData.groupSlug, '');
	assert.equal(loadData.prefill.amount, 25);
	assert.equal(loadData.recipient?.type, 'main');
	assert.equal(loadData.recipient?.label, '3 Feet Please');
	assert.equal(loadData.recipient?.group, null);
	assert.equal(loadData.recipient?.donationEnabled, true);
	assert.equal(loadData.taxNotice, MAIN_ORG_TAX_NOTICE);
	assert.equal(loadData.showManageMain, true);

	// SSR render DonatePage for flagship gift
	const donateRender = render(DonatePage, {
		props: { data: loadData }
	});
	assert.match(donateRender.body, /501\(c\)\(3\) Nonprofit/);
	assert.match(donateRender.body, new RegExp(`EIN ${MAIN_ORG_EIN}`));
	assert.ok(donateRender.body.includes(MAIN_ORG_TAX_NOTICE));
	assert.equal(donateRender.body.includes(GROUP_TAX_NOTICE), false);

	// Unpublished group recipient in getDonationRecipient must be rejected
	await assert.rejects(
		() => getDonationRecipient({ recipientType: 'group', groupSlug: 'secret-draft-group' }),
		/Group not found\./
	);

	// DonatePage hides /groups/[slug] back-link when an unpublished group state is passed
	const unpublishedFallbackRender = render(DonatePage, {
		props: {
			data: {
				...loadData,
				groupSlug: 'secret-draft-group',
				showManageMain: false,
				recipient: {
					type: 'group',
					label: 'Secret Draft Group',
					group: {
						id: 'group-unpublished',
						slug: 'secret-draft-group',
						name: 'Secret Draft Group',
						is_published: false
					},
					donationEnabled: false,
					claimed: false,
					accountConnected: false,
					accountReady: false
				},
				taxNotice: GROUP_TAX_NOTICE
			}
		}
	});
	assert.doesNotMatch(unpublishedFallbackRender.body, /\/groups\/secret-draft-group/);

	// End-to-end PaymentIntent creation + finalization for groupSlug='3-feet-please'
	mockRuntime.stripeClient = {
		paymentIntents: {
			async create(params, options) {
				assert.equal(options?.stripeAccount, 'acct_shared_3fp');
				assert.equal(params.metadata.recipient_type, 'main');
				assert.equal(params.metadata.recipient_slug, '');
				return {
					id: 'pi_flagship_25',
					client_secret: 'pi_flagship_25_secret_123',
					amount: params.amount,
					currency: params.currency
				};
			},
			async retrieve(id, _params, options) {
				assert.equal(id, 'pi_flagship_25');
				assert.equal(options?.stripeAccount, 'acct_shared_3fp');
				return {
					id: 'pi_flagship_25',
					status: 'succeeded',
					amount: 2500,
					amount_received: 2500,
					currency: 'usd',
					receipt_email: 'supporter@example.org',
					metadata: {
						recipient_type: 'main',
						recipient_slug: '',
						donor_name: 'Jordan Rider',
						donor_email: 'supporter@example.org',
						update_revision: '0'
					}
				};
			}
		},
		checkout: {
			sessions: {
				async create(params) {
					return {
						id: 'cs_flagship_25',
						url: 'https://checkout.stripe.com/pay/cs_flagship_25',
						success_url: params.success_url,
						cancel_url: params.cancel_url
					};
				}
			}
		}
	};

	const intentResult = await createDonationPaymentIntent({
		requestUrl: new URL('https://3fp.org/api/donations/create-payment-intent'),
		recipientType: 'group',
		groupSlug: '3-feet-please',
		amount: 25,
		donorName: 'Jordan Rider',
		donorEmail: 'supporter@example.org',
		donorMessage: 'Keep cyclists safe!',
		requestAnonymity: false
	});
	assert.equal(intentResult.ok, true);
	assert.equal(intentResult.returnUrl, 'https://3fp.org/donate/success');
	assert.equal(db.tables.donations.length, 1);
	assert.equal(db.tables.donations[0].donation_account_id, MAIN_ORG_DONATION_ACCOUNT_ID);
	assert.equal(db.tables.donations[0].recipient_type, 'organization');

	const checkoutResult = await createDonationCheckout({
		requestUrl: new URL('https://3fp.org/api/donations/checkout'),
		recipientType: 'group',
		groupSlug: '3-feet-please',
		amount: 25,
		donorName: 'Jordan Rider',
		donorEmail: 'supporter@example.org',
		donorMessage: '',
		requestAnonymity: false
	});
	assert.equal(checkoutResult.ok, true);

	/** @type {any[]} */
	const sentEmails = [];
	const emailFetch = async (_url, init) => {
		sentEmails.push(JSON.parse(String(init?.body || '{}')));
		return new Response(JSON.stringify({ ok: true }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};

	const finalized = await finalizeDonationByPaymentIntentId('pi_flagship_25', emailFetch);
	assert.equal(finalized.ok, true);
	if (finalized.ok) {
		assert.equal(finalized.paid, true);
	}
	assert.equal(sentEmails.length, 2);

	const donorEmail = sentEmails.find((msg) => msg.to === 'supporter@example.org');
	assert.ok(donorEmail, 'expected donor confirmation email');
	assert.ok(donorEmail.text.includes(MAIN_ORG_TAX_NOTICE));
	assert.ok(donorEmail.html.includes(MAIN_ORG_TAX_NOTICE));
	assert.equal(donorEmail.text.includes(GROUP_TAX_NOTICE), false);

	const adminEmail = sentEmails.find((msg) => Array.isArray(msg.to));
	assert.ok(adminEmail, 'expected admin notification email');
	assert.deepEqual(adminEmail.to, ['board@3fp.org']);

	// Also verify legacy rows tagged with recipient_slug='3-feet-please' emit MAIN_ORG_TAX_NOTICE and notify admins
	const legacyDonorContent = buildDonorEmailContent({
		recipient_type: 'group',
		recipient_slug: '3-feet-please',
		recipient_display_name: '3 Feet Please',
		amount_total_cents: 2500,
		currency: 'usd'
	});
	assert.ok(legacyDonorContent.text.includes(MAIN_ORG_TAX_NOTICE));
	const legacyRecipients = await resolveRecipientEmails(db, {
		recipient_type: 'group',
		recipient_slug: '3-feet-please'
	});
	assert.deepEqual(legacyRecipients, ['board@3fp.org']);

	const legacyGroupIdRecipients = await resolveRecipientEmails(db, {
		recipient_type: 'group',
		recipient_group_id: 'group-flagship'
	});
	assert.deepEqual(legacyGroupIdRecipients, ['board@3fp.org']);

	// Non-flagship group rows (even when donation_account_id is 'main') must keep GROUP_TAX_NOTICE and notify group contact email
	const nonFlagshipGroupDonorContent = buildDonorEmailContent({
		donation_account_id: MAIN_ORG_DONATION_ACCOUNT_ID,
		recipient_type: 'group',
		recipient_display_name: 'Desert Spokes Coalition',
		recipient_contact_email: 'treasurer@example.org',
		amount_total_cents: 6500,
		currency: 'usd'
	});
	assert.ok(nonFlagshipGroupDonorContent.text.includes(GROUP_TAX_NOTICE));
	assert.equal(nonFlagshipGroupDonorContent.text.includes(MAIN_ORG_TAX_NOTICE), false);
	const nonFlagshipGroupRecipients = await resolveRecipientEmails(db, {
		donation_account_id: MAIN_ORG_DONATION_ACCOUNT_ID,
		recipient_type: 'group',
		recipient_display_name: 'Desert Spokes Coalition',
		recipient_contact_email: 'treasurer@example.org'
	});
	assert.deepEqual(nonFlagshipGroupRecipients, ['treasurer@example.org']);
});

test('/donate/success maps group=3-feet-please to /donate in loader and component states', async () => {
	const missingRefData = await loadDonateSuccessPage({
		url: new URL('https://3fp.org/donate/success?group=3-feet-please'),
		fetch: globalThis.fetch
	});
	assert.equal(missingRefData.ok, false);
	assert.equal(missingRefData.donateAgainHref, '/donate');

	mockPageState.url = new URL('https://3fp.org/donate/success?group=3-feet-please');
	const errorRender = render(DonateSuccessPage, {
		props: {
			data: {
				ok: false,
				error: 'Missing Stripe payment reference.',
				donateAgainHref: '/groups/3-feet-please/donate'
			}
		}
	});
	assert.ok(parseAnchors(errorRender.body).some((a) => a.href === '/donate'));
	assert.doesNotMatch(errorRender.body, /\/groups\/3-feet-please\/donate/);

	const paidRender = render(DonateSuccessPage, {
		props: {
			data: {
				ok: true,
				paid: true,
				donateAgainHref: '/groups/3-feet-please/donate',
				donation: {
					recipientDisplayName: '3 Feet Please',
					recipientType: 'organization',
					amount: '$25.00'
				}
			}
		}
	});
	assert.ok(
		parseAnchors(paidRender.body).some((a) => a.href === '/donate' && /Donate Again/i.test(a.text))
	);
	assert.doesNotMatch(paidRender.body, /\/groups\/3-feet-please\/donate/);
});

test('legacy /groups/3-feet-please/donate and /groups/3-feet-please/assets redirect HTTP 308 while unpublished groups return HTTP 404', async () => {
	// 1. /groups/3-feet-please/donate -> HTTP 308 /donate (preserving query params)
	await assert.rejects(
		() =>
			loadGroupDonatePage({
				params: { slug: '3-feet-please' },
				url: new URL('https://3fp.org/groups/3-feet-please/donate')
			}),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 308);
			assert.equal(thrown?.location, '/donate');
			return true;
		}
	);

	await assert.rejects(
		() =>
			loadGroupDonatePage({
				params: { slug: '3-feet-please' },
				url: new URL('https://3fp.org/groups/3-feet-please/donate?amount=50&canceled=1')
			}),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 308);
			assert.equal(thrown?.location, '/donate?amount=50&canceled=1');
			return true;
		}
	);

	// 2. Unpublished group on /groups/[slug]/donate -> HTTP 404
	const db = createMockSupabase({
		groups: [
			{
				id: 'group-flagship',
				slug: '3-feet-please',
				name: '3 Feet Please',
				is_published: false
			},
			{
				id: 'group-unpublished',
				slug: 'unpublished-riders',
				microsite_slug: 'unpublishedriders',
				name: 'Unpublished Riders',
				is_published: false
			}
		],
		profiles: [
			{ user_id: 'owner-1', admin: false },
			{ user_id: 'visitor-1', admin: false }
		],
		group_members: [{ group_id: 'group-unpublished', user_id: 'owner-1', role: 'owner' }]
	});
	mockRuntime.serviceSupabase = db;
	mockRuntime.requestSupabase = db;
	mockRuntime.assetsReadClient = db;
	mockRuntime.assetBuckets = [
		{
			slug: 'logos',
			label: 'Logos',
			asset_count: 2,
			assets: [{ id: 'asset-link-1', isLink: true, href: '/join', external_url: '/join' }],
			file_assets: [],
			image_assets: [],
			link_assets: [{ id: 'asset-link-1', isLink: true, href: '/join', external_url: '/join' }]
		}
	];

	await assert.rejects(
		() =>
			loadGroupDonatePage({
				params: { slug: 'unpublished-riders' },
				url: new URL('https://3fp.org/groups/unpublished-riders/donate')
			}),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 404);
			return true;
		}
	);

	// 3. Public /groups/3-feet-please/assets -> HTTP 308 /3feetplease/assets
	mockRuntime.session = { accessToken: null, user: null };
	await assert.rejects(
		() =>
			loadGroupAssetsPage({
				params: { slug: '3-feet-please' },
				cookies: {},
				url: new URL('https://3fp.org/groups/3-feet-please/assets')
			}),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 308);
			assert.equal(thrown?.location, '/3feetplease/assets');
			return true;
		}
	);

	// Authenticated non-manager on /groups/3-feet-please/assets also redirects 308
	mockRuntime.session = { accessToken: 'tok-visitor', user: { id: 'visitor-1' } };
	await assert.rejects(
		() =>
			loadGroupAssetsPage({
				params: { slug: '3-feet-please' },
				cookies: {},
				url: new URL('https://3fp.org/groups/3-feet-please/assets?bucket=logos')
			}),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 308);
			assert.equal(thrown?.location, '/3feetplease/assets?bucket=logos');
			return true;
		}
	);

	// 4. Non-manager on unpublished group /groups/unpublished-riders/assets -> HTTP 404
	await assert.rejects(
		() =>
			loadGroupAssetsPage({
				params: { slug: 'unpublished-riders' },
				cookies: {},
				url: new URL('https://3fp.org/groups/unpublished-riders/assets')
			}),
		(/** @type {any} */ thrown) => {
			assert.equal(thrown?.status, 404);
			return true;
		}
	);

	// 5. Group owner on /groups/unpublished-riders/assets succeeds and renders zero broken /groups/unpublished-riders back-links
	mockRuntime.session = { accessToken: 'tok-owner', user: { id: 'owner-1' } };
	const ownerAssetsData = await loadGroupAssetsPage({
		params: { slug: 'unpublished-riders' },
		cookies: {},
		url: new URL('https://3fp.org/groups/unpublished-riders/assets')
	});
	assert.equal(ownerAssetsData.can_edit, true);
	assert.equal(ownerAssetsData.buckets[0]?.link_assets[0]?.href, '/unpublishedriders/join');

	const assetsRender = render(GroupAssetsPage, {
		props: { data: ownerAssetsData }
	});
	const assetsAnchors = parseAnchors(assetsRender.body);
	assert.equal(
		assetsAnchors.some((a) => a.href === '/groups/unpublished-riders'),
		false,
		'unpublished group assets page must not render a broken Back to group link'
	);
	assert.ok(
		assetsAnchors.some((a) => a.href === '/groups/unpublished-riders/manage/assets'),
		'manager still sees Manage assets link'
	);
});
