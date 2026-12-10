import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile, compileModule } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
	RESERVED_GROUP_SOCIAL_LINK_KEYS,
	applyGroupCoverAltToSocialLinks,
	isReservedGroupSocialLinkKey,
	resolveGroupCoverAlt,
	sanitizeGroupCoverAlt
} from '#lib/groups/socialLinks.js';
import {
	extractPresenceStudioFormValues,
	syncSiteConfigWithCoreGroup
} from '#lib/groups/presenceStudio.js';
import { calculateGroupCompleteness } from '#lib/server/groupCompleteness.js';
import { publishGroupPresence } from '#lib/server/groupPresencePublish.js';
import { buildDefaultGroupSiteConfig } from '#lib/microsites/config.js';
import { deriveMicrositeCapabilities } from '#lib/microsites/capabilities.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/groups'),
	data: { turnstileEnabled: false }
};

/** @type {Record<string, any>} */
const mockRuntime = {
	session: { accessToken: null, user: null, verified: false },
	serviceSupabase: null,
	requestSupabase: null,
	publicSupabase: null,
	mirrorRemoteImage: null
};

globalThis.__COVER_ALT_TEST_PAGE_STATE__ = mockPageState;
globalThis.__COVER_ALT_TEST_RUNTIME__ = mockRuntime;

const VIRTUAL_APP_STATE = 'virtual:cover-alt-app-state';
const VIRTUAL_APP_FORMS = 'virtual:cover-alt-app-forms';
const VIRTUAL_APP_NAVIGATION = 'virtual:cover-alt-app-navigation';
const VIRTUAL_APP_ENV = 'virtual:cover-alt-app-env';
const VIRTUAL_APP_ENV_PRIVATE = 'virtual:cover-alt-app-env-private';
const VIRTUAL_APP_ENV_PUBLIC = 'virtual:cover-alt-app-env-public';
const VIRTUAL_SUPABASE_PUBLIC = 'virtual:cover-alt-supabase-public';
const VIRTUAL_SUPABASE_SERVER = 'virtual:cover-alt-supabase-server';
const VIRTUAL_SESSION = 'virtual:cover-alt-session';
const VIRTUAL_REMOTE_IMAGES = 'virtual:cover-alt-remote-images';
const VIRTUAL_LAZY_IMAGE = 'virtual:cover-alt-lazy-image';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/state') {
			return { url: VIRTUAL_APP_STATE, shortCircuit: true };
		}
		if (specifier === '$app/forms') {
			return { url: VIRTUAL_APP_FORMS, shortCircuit: true };
		}
		if (specifier === '$app/navigation') {
			return { url: VIRTUAL_APP_NAVIGATION, shortCircuit: true };
		}
		if (specifier === '$app/environment' || specifier === '$app/env') {
			return { url: VIRTUAL_APP_ENV, shortCircuit: true };
		}
		if (specifier === '$app/env/private' || specifier === '$env/dynamic/private') {
			return { url: VIRTUAL_APP_ENV_PRIVATE, shortCircuit: true };
		}
		if (specifier === '$app/env/public' || specifier === '$env/dynamic/public') {
			return { url: VIRTUAL_APP_ENV_PUBLIC, shortCircuit: true };
		}
		if (specifier === '#lib/supabaseClient' || specifier === '#lib/supabaseClient.js') {
			return { url: VIRTUAL_SUPABASE_PUBLIC, shortCircuit: true };
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return { url: VIRTUAL_SUPABASE_SERVER, shortCircuit: true };
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return { url: VIRTUAL_SESSION, shortCircuit: true };
		}
		if (specifier === '#lib/server/remoteImages' || specifier === '#lib/server/remoteImages.js') {
			return { url: VIRTUAL_REMOTE_IMAGES, shortCircuit: true };
		}
		if (specifier === '#lib/media/lazyImage' || specifier === '#lib/media/lazyImage.js') {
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
			context.parentURL?.startsWith('file://')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			if (!fs.existsSync(path.resolve(parentDir, specifier))) {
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
		}
		return nextResolve(specifier, {
			...context,
			conditions: [...new Set([...(context.conditions || []), 'svelte'])]
		});
	},
	load(url, context, nextLoad) {
		if (url === VIRTUAL_APP_STATE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__COVER_ALT_TEST_PAGE_STATE__;'
			};
		}
		if (url === VIRTUAL_APP_FORMS) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function enhance() {
						return { destroy() {} };
					}
					export async function applyAction() {}
					export function deserialize() {
						return {};
					}
				`
			};
		}
		if (url === VIRTUAL_APP_NAVIGATION) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function beforeNavigate() {}
					export function afterNavigate() {}
					export async function goto() {}
					export async function invalidate() {}
					export async function invalidateAll() {}
					export async function refreshAll() {}
					export function pushState() {}
					export function replaceState() {}
				`
			};
		}
		if (url === VIRTUAL_APP_ENV) {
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
		if (url === VIRTUAL_APP_ENV_PRIVATE) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
					export const env = {
						PUBLIC_URL_BASE: 'https://3fp.org',
						SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret'
					};
				`
			};
		}
		if (url === VIRTUAL_APP_ENV_PUBLIC) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
					export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
					export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
					export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
					export const PUBLIC_TURNSTILE_SITE_KEY = '';
					export const PUBLIC_URL_BASE = 'https://3fp.org';
					export const env = {
						PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
						PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder',
						PUBLIC_URL_BASE: 'https://3fp.org'
					};
				`
			};
		}
		if (url === VIRTUAL_SUPABASE_PUBLIC) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export const supabase = {
						from(table) {
							return globalThis.__COVER_ALT_TEST_RUNTIME__.publicSupabase.from(table);
						}
					};
				`
			};
		}
		if (url === VIRTUAL_SUPABASE_SERVER) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export function createServiceSupabaseClient() {
						return globalThis.__COVER_ALT_TEST_RUNTIME__.serviceSupabase;
					}
					export function createRequestSupabaseClient() {
						return globalThis.__COVER_ALT_TEST_RUNTIME__.requestSupabase;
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
						return globalThis.__COVER_ALT_TEST_RUNTIME__.session;
					}
				`
			};
		}
		if (url === VIRTUAL_REMOTE_IMAGES) {
			return {
				format: 'module',
				shortCircuit: true,
				source: `
					export async function mirrorRemoteImageToStorage(client, remoteUrl, destBasePath) {
						if (typeof globalThis.__COVER_ALT_TEST_RUNTIME__.mirrorRemoteImage === 'function') {
							return globalThis.__COVER_ALT_TEST_RUNTIME__.mirrorRemoteImage(client, remoteUrl, destBasePath);
						}
						return null;
					}
					export async function prepareRemoteImage() {
						return null;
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
		if (url.endsWith('.svelte.js')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compileModule(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			if (!filename.includes(`${path.sep}node_modules${path.sep}`)) {
				assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			}
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const {
	CONTACT_ICON_MAP,
	CONTACT_LABELS,
	CTA_ICON_MAP,
	buildContactLinks,
	extractSocialLinks,
	selectPrimaryCta
} = await import('#lib/groups/contactLinks.js');
const { invalidateMicrositePageCache, loadGroupMicrosite } = await import('./groupSites.js');
const { loadOwnedGroups } = await import('./sectionNavigation.js');
const { actions: newGroupActions, load: loadNewGroupPage } = /** @type {any} */ (
	await import('../../routes/groups/new/+page.server.js')
);
const { actions: presenceActions } = /** @type {any} */ (
	await import('../../routes/groups/[slug]/manage/presence/+page.server.js')
);
const { load: loadMyGroupsPage } = /** @type {any} */ (
	await import('../../routes/groups/my/+page.server.js')
);
const { load: loadMicrositeLayout } = /** @type {any} */ (
	await import('../../routes/[siteSlug]/+layout.server.js')
);

const { default: NewGroupPage } = await import('../../routes/groups/new/+page.svelte');
const { default: GroupProfilePage } = await import('../../routes/groups/[slug]/+page.svelte');
const { default: MicrositePage } = await import('../../routes/[siteSlug]/+page.svelte');
const { default: MicrositeJoinPage } = await import('../../routes/[siteSlug]/join/+page.svelte');
const { default: GroupHeroCard } = await import('../components/groups/GroupHeroCard.svelte');
const { default: MyGroupsPage } = await import('../../routes/groups/my/+page.svelte');
const { default: ManageGroupLayout } =
	await import('../../routes/groups/[slug]/manage/+layout.svelte');
const { default: ManageGroupPage } = await import('../../routes/groups/[slug]/manage/+page.svelte');
const { default: PresenceStudioPage } =
	await import('../../routes/groups/[slug]/manage/presence/+page.svelte');
const { default: GroupSitePreview } = await import('../components/groups/GroupSitePreview.svelte');
const { default: GroupSiteBlockEditor } =
	await import('../components/groups/GroupSiteBlockEditor.svelte');

/**
 * Minimal chainable Supabase mock supporting select/update/insert/delete/rpc.
 *
 * @param {Record<string, any[]>} initialTables
 * @param {{ onRpc?: (fn: string, params: Record<string, any>) => any }} [options]
 */
function createMockSupabase(initialTables = {}, options = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {};
	for (const [name, rows] of Object.entries(initialTables)) {
		tables[name] = rows.map((row) => structuredClone(row));
	}
	/** @type {Array<{ table: string, values: Record<string, any>, filters: any[] }>} */
	const updates = [];
	/** @type {Array<{ fn: string, params: Record<string, any> }>} */
	const rpcCalls = [];

	function matchesOrClause(row, expression) {
		const parts = String(expression || '')
			.split(',')
			.map((part) => part.trim())
			.filter(Boolean);
		if (!parts.length) return true;
		return parts.some((part) => {
			const eqMatch = part.match(/^([a-z0-9_]+)\.eq\.(.+)$/i);
			if (eqMatch) {
				return String(row?.[eqMatch[1]] ?? '') === eqMatch[2];
			}
			const ilikeMatch = part.match(/^([a-z0-9_]+)\.ilike\.(.+)$/i);
			if (ilikeMatch) {
				const needle = ilikeMatch[2].replace(/^%+|%+$/g, '').toLowerCase();
				return String(row?.[ilikeMatch[1]] ?? '')
					.toLowerCase()
					.includes(needle);
			}
			return false;
		});
	}

	function matchesFilters(row, filters) {
		for (const filter of filters) {
			if (filter.type === 'eq' && row?.[filter.column] !== filter.value) return false;
			if (filter.type === 'neq' && row?.[filter.column] === filter.value) return false;
			if (filter.type === 'in' && !filter.values.includes(row?.[filter.column])) return false;
			if (filter.type === 'or' && !matchesOrClause(row, filter.expression)) return false;
		}
		return true;
	}

	return {
		tables,
		updates,
		rpcCalls,
		async rpc(fn, params) {
			rpcCalls.push({ fn, params: structuredClone(params) });
			if (options.onRpc) {
				return options.onRpc(fn, params);
			}
			return { data: null, error: null };
		},
		from(tableName) {
			if (!tables[tableName]) tables[tableName] = [];
			/** @type {any[]} */
			const filters = [];
			/** @type {'select' | 'update' | 'insert' | 'delete'} */
			let mode = 'select';
			/** @type {any} */
			let pendingPayload = null;
			let singleMode = null;

			const execute = () => {
				const rows = tables[tableName];
				if (mode === 'insert') {
					const items = Array.isArray(pendingPayload) ? pendingPayload : [pendingPayload];
					for (const item of items) {
						rows.push(structuredClone(item));
					}
					return { data: items, error: null };
				}
				if (mode === 'update') {
					const matched = rows.filter((row) => matchesFilters(row, filters));
					for (const row of matched) {
						Object.assign(row, structuredClone(pendingPayload));
					}
					updates.push({
						table: tableName,
						values: structuredClone(pendingPayload),
						filters: [...filters]
					});
					return { data: matched, error: null };
				}
				if (mode === 'delete') {
					const kept = rows.filter((row) => !matchesFilters(row, filters));
					tables[tableName] = kept;
					return { data: null, error: null };
				}
				const matched = rows.filter((row) => matchesFilters(row, filters));
				if (singleMode === 'maybeSingle' || singleMode === 'single') {
					return { data: matched[0] ?? null, error: null };
				}
				return { data: matched, error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				update(values) {
					mode = 'update';
					pendingPayload = values;
					return builder;
				},
				insert(values) {
					mode = 'insert';
					pendingPayload = values;
					return builder;
				},
				delete() {
					mode = 'delete';
					return builder;
				},
				eq(column, value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				neq(column, value) {
					filters.push({ type: 'neq', column, value });
					return builder;
				},
				in(column, values) {
					filters.push({ type: 'in', column, values });
					return builder;
				},
				or(expression) {
					filters.push({ type: 'or', expression });
					return builder;
				},
				order() {
					return builder;
				},
				limit() {
					return builder;
				},
				maybeSingle() {
					singleMode = 'maybeSingle';
					return Promise.resolve(execute());
				},
				single() {
					singleMode = 'single';
					return Promise.resolve(execute());
				},
				then(onFulfilled, onRejected) {
					return Promise.resolve(execute()).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

/**
 * Build a FormData POST Request.
 * @param {string} url
 * @param {Record<string, string | string[]>} fields
 */
function buildFormRequest(url, fields) {
	const formData = new FormData();
	for (const [key, raw] of Object.entries(fields)) {
		if (Array.isArray(raw)) {
			for (const entry of raw) formData.append(key, entry);
		} else {
			formData.set(key, raw);
		}
	}
	return new Request(url, { method: 'POST', body: formData });
}

test('sanitizeGroupCoverAlt, resolveGroupCoverAlt, and reserved social link guards strip metadata keys from contact links, primary CTAs, and completeness', () => {
	assert.deepEqual([...RESERVED_GROUP_SOCIAL_LINK_KEYS].sort(), [
		'cover_photo_alt',
		'instagram_posts'
	]);
	assert.equal(isReservedGroupSocialLinkKey('cover_photo_alt'), true);
	assert.equal(isReservedGroupSocialLinkKey('INSTAGRAM_POSTS'), true);
	assert.equal(isReservedGroupSocialLinkKey('instagram'), false);

	const longAlt = `   Riders rolling across Tempe Town Lake bridge at golden hour ${'with lights '.repeat(12)}   `;
	assert.ok(longAlt.length > 150);
	const sanitized = sanitizeGroupCoverAlt(longAlt, {
		imageUrl: 'https://cdn.example.org/groups/tempe/cover.webp'
	});
	assert.ok(sanitized.length > 0 && sanitized.length <= 150);

	// Filename-matching placeholder text is rejected so fallback applies cleanly
	assert.equal(
		sanitizeGroupCoverAlt('IMG_4029.jpg', {
			imageUrl: 'https://cdn.example.org/IMG_4029.jpg'
		}),
		''
	);

	const withCover = applyGroupCoverAltToSocialLinks(
		{
			instagram: 'https://www.instagram.com/tempebikerides',
			instagram_posts: ['https://www.instagram.com/p/ABC123/']
		},
		{
			coverAlt: longAlt,
			hasCover: true,
			imageUrl: 'https://cdn.example.org/groups/tempe/cover.webp'
		}
	);
	assert.equal(withCover.cover_photo_alt, sanitized);
	assert.deepEqual(withCover.instagram_posts, ['https://www.instagram.com/p/ABC123/']);

	const cleared = applyGroupCoverAltToSocialLinks(withCover, {
		coverAlt: sanitized,
		hasCover: false
	});
	assert.equal('cover_photo_alt' in cleared, false);
	assert.equal(cleared.instagram, 'https://www.instagram.com/tempebikerides');

	const groupOnlyReserved = {
		name: 'Tempe Sunset Rollers',
		cover_photo_url: 'https://cdn.example.org/groups/tempe/cover.webp',
		preferred_cta_kind: 'cover_photo_alt',
		social_links: {
			cover_photo_alt: 'https://evil.example.org/not-a-social-link',
			instagram_posts: ['https://www.instagram.com/p/ABC123/']
		}
	};
	assert.deepEqual(extractSocialLinks(groupOnlyReserved), []);
	assert.deepEqual(buildContactLinks(groupOnlyReserved), []);
	assert.equal(selectPrimaryCta(groupOnlyReserved, buildContactLinks(groupOnlyReserved)), null);

	const completenessWithCoverOnly = calculateGroupCompleteness({
		name: 'Tempe Sunset Rollers',
		cover_photo_url: 'https://cdn.example.org/groups/tempe/cover.webp',
		social_links: null
	});
	const completenessWithReservedOnly = calculateGroupCompleteness(groupOnlyReserved);
	assert.equal(
		completenessWithReservedOnly,
		completenessWithCoverOnly,
		'reserved keys inside social_links must not inflate social completeness'
	);

	assert.equal(
		resolveGroupCoverAlt({
			name: 'Tempe Sunset Rollers',
			cover_photo_url: 'https://cdn.example.org/cover.webp',
			social_links: { cover_photo_alt: 'Sunset peloton crossing Mill Avenue bridge' }
		}),
		'Sunset peloton crossing Mill Avenue bridge'
	);
	assert.equal(
		resolveGroupCoverAlt({
			name: 'Tempe Sunset Rollers',
			cover_photo_url: 'https://cdn.example.org/cover.webp',
			social_links: {}
		}),
		'Tempe Sunset Rollers cover'
	);
});

test('/groups/new action persists only visible fields + coordinates, saves null website_url when blank, skips hidden fields & logo mirroring, and preserves visible + social + cover_photo_alt values on 400 and 409 reloads', async () => {
	const existingGroup = {
		id: 'existing-group-1',
		slug: 'mesa-morning-velo',
		name: 'Mesa Morning Velo',
		city: 'Mesa',
		state_region: 'AZ',
		country: 'US',
		website_url: 'https://mesamorningvelo.example.org',
		social_links: {
			instagram: 'https://www.instagram.com/mesamorningvelo',
			cover_photo_alt: 'Existing cover alt text'
		}
	};

	const overlongAlt =
		'Peloton of forty riders climbing Usery Pass Road at sunrise with high-visibility jerseys, desert saguaros, and sweeping mountain views across East Mesa Arizona';
	assert.ok(overlongAlt.length > 150);

	/** @type {any} */
	let createdRpcPayload = null;
	/** @type {string[]} */
	const mirroredPaths = [];
	const db = createMockSupabase(
		{ groups: [existingGroup] },
		{
			onRpc(fn, params) {
				if (fn === 'create_group_with_owner') {
					createdRpcPayload = params.group_data;
					return {
						data: { id: 'created-group-99', slug: params.group_data.slug },
						error: null
					};
				}
				return { data: null, error: null };
			}
		}
	);

	mockRuntime.session = {
		accessToken: 'token-new-group',
		user: { id: 'user-owner-1' },
		verified: true
	};
	mockRuntime.requestSupabase = db;
	mockRuntime.serviceSupabase = db;
	mockRuntime.mirrorRemoteImage = async (_client, _remoteUrl, destBasePath) => {
		mirroredPaths.push(destBasePath);
		return `https://ci-placeholder.supabase.co/storage/v1/object/public/storage/${destBasePath}.webp`;
	};

	const baseFields = {
		website_url: '',
		suggested_website_url: 'https://should-never-be-used.example.org',
		membership_info: 'Hidden AI dues info',
		specific_meeting_point_address: '123 Hidden Trailhead Rd',
		service_area_description: 'Hidden service area',
		activity_frequency: 'Weekly',
		typical_activity_day_time: 'Saturdays 6am',
		logo_url: 'https://images.example.org/hidden-logo.png',
		latitude: '33.415184',
		longitude: '-111.831472',
		social_links: JSON.stringify({
			instagram: 'https://www.instagram.com/mesamorningvelo',
			facebook: 'https://facebook.com/mesamorningvelo',
			discord: 'https://discord.gg/mesavelo',
			strava: 'https://www.strava.com/clubs/mesavelo',
			cover_photo_alt: 'stale-untrusted-alt',
			instagram_posts: ['https://www.instagram.com/p/XYZ/']
		}),
		cover_photo_url: 'https://images.example.org/usery-pass.jpg',
		cover_photo_alt: overlongAlt,
		city: 'Mesa',
		country: 'US'
	};

	// 1. 400 validation failure (missing required state_region & name) preserves visible fields, social_links, and sanitized cover_photo_alt
	const invalidResult = await newGroupActions.default({
		request: buildFormRequest('https://3fp.org/groups/new', baseFields),
		cookies: {},
		getClientAddress: () => '203.0.113.10'
	});
	assert.equal(invalidResult.status, 400);
	assert.equal(invalidResult.data.values.website_url, '');
	assert.ok(
		invalidResult.data.values.cover_photo_alt.length > 0 &&
			invalidResult.data.values.cover_photo_alt.length <= 150
	);
	const restoredSocials400 = JSON.parse(invalidResult.data.values.social_links);
	assert.equal(restoredSocials400.instagram, 'https://www.instagram.com/mesamorningvelo');
	assert.equal(restoredSocials400.facebook, 'https://facebook.com/mesamorningvelo');
	assert.equal(restoredSocials400.discord, 'https://discord.gg/mesavelo');
	assert.equal(restoredSocials400.strava, 'https://www.strava.com/clubs/mesavelo');
	assert.equal(restoredSocials400.cover_photo_alt, invalidResult.data.values.cover_photo_alt);
	assert.equal('instagram_posts' in restoredSocials400, false);

	// 2. 409 duplicate warning preserves all visible fields and social links cleanly
	const duplicateResult = await newGroupActions.default({
		request: buildFormRequest('https://3fp.org/groups/new', {
			...baseFields,
			name: 'Mesa Morning Velo',
			state_region: 'AZ'
		}),
		cookies: {},
		getClientAddress: () => '203.0.113.11'
	});
	assert.equal(duplicateResult.status, 409);
	assert.equal(duplicateResult.data.needs_duplicate_override, true);
	assert.equal(
		duplicateResult.data.values.cover_photo_alt,
		invalidResult.data.values.cover_photo_alt
	);
	const restoredSocials409 = JSON.parse(duplicateResult.data.values.social_links);
	assert.equal(restoredSocials409.discord, 'https://discord.gg/mesavelo');
	assert.equal(restoredSocials409.cover_photo_alt, invalidResult.data.values.cover_photo_alt);

	// 3. Submitting with allow_duplicate_override=1 persists null website_url (no suggested_website_url fallback),
	//    drops all hidden AI profile fields, skips logo_url mirroring, and preserves coordinates + sanitized cover_photo_alt
	await assert.rejects(
		async () => {
			await newGroupActions.default({
				request: buildFormRequest('https://3fp.org/groups/new', {
					...baseFields,
					name: 'Mesa Morning Velo',
					state_region: 'AZ',
					allow_duplicate_override: '1'
				}),
				cookies: {},
				getClientAddress: () => '203.0.113.12'
			});
		},
		(/** @type {any} */ redirectObj) => {
			assert.equal(redirectObj.status, 303);
			assert.equal(redirectObj.location, '/groups/mesa-morning-velo/manage/presence');
			return true;
		}
	);
	assert.ok(createdRpcPayload);
	assert.equal(createdRpcPayload.website_url, null);
	assert.equal(createdRpcPayload.latitude, 33.415184);
	assert.equal(createdRpcPayload.longitude, -111.831472);
	assert.equal('membership_info' in createdRpcPayload, false);
	assert.equal('specific_meeting_point_address' in createdRpcPayload, false);
	assert.equal('service_area_description' in createdRpcPayload, false);
	assert.equal('activity_frequency' in createdRpcPayload, false);
	assert.equal('typical_activity_day_time' in createdRpcPayload, false);
	assert.equal('logo_url' in createdRpcPayload, false);
	assert.deepEqual(mirroredPaths, ['groups/created-group-99/cover']);
	assert.equal(
		createdRpcPayload.social_links.cover_photo_alt,
		invalidResult.data.values.cover_photo_alt
	);
	assert.ok(createdRpcPayload.social_links.cover_photo_alt.length <= 150);
	assert.equal(createdRpcPayload.social_links.discord, 'https://discord.gg/mesavelo');
	assert.equal('instagram_posts' in createdRpcPayload.social_links, false);
});

test('/groups/new load skips Supabase taxonomy queries when signed out and queries taxonomies when signed in', async () => {
	/** @type {string[]} */
	const queriedTables = [];
	mockRuntime.publicSupabase = {
		from(/** @type {string} */ table) {
			queriedTables.push(table);
			const chain = {
				select() {
					return chain;
				},
				neq() {
					return chain;
				},
				order() {
					return Promise.resolve({ data: [{ id: 1, name: `${table}-item` }], error: null });
				}
			};
			return chain;
		}
	};

	mockRuntime.session = { accessToken: null, user: null, verified: false };
	const signedOutData = await loadNewGroupPage({ cookies: {} });
	assert.deepEqual(signedOutData, {
		group_types: [],
		audience_focuses: [],
		riding_disciplines: [],
		skill_levels: []
	});
	assert.equal(queriedTables.length, 0, 'signed-out load must run zero taxonomy queries');

	mockRuntime.session = {
		accessToken: 'token-signed-in',
		user: { id: 'user-owner-1' },
		verified: true
	};
	const signedInData = await loadNewGroupPage({ cookies: {} });
	assert.equal(queriedTables.length, 4);
	assert.equal(signedInData.group_types.length, 1);
	assert.equal(signedInData.audience_focuses.length, 1);
	assert.equal(signedInData.riding_disciplines.length, 1);
	assert.equal(signedInData.skill_levels.length, 1);
});

test('publishGroupPresence saves sanitized cover_photo_alt in groups.social_links and clears cover_photo_alt when clear_cover=1 or no cover exists', async () => {
	const groupId = 'group-presence-alt';
	let groupRow = {
		id: groupId,
		slug: 'canal-cruisers',
		name: 'Canal Cruisers',
		tagline: 'Evening canal rides',
		description: 'Flat social loops along the Arizona Canal.',
		city: 'Scottsdale',
		state_region: 'AZ',
		country: 'US',
		logo_url: null,
		cover_photo_url:
			'https://example.supabase.co/storage/v1/object/public/storage/groups/group-presence-alt/cover.webp',
		social_links: {
			instagram: 'https://www.instagram.com/canalcruisers',
			instagram_posts: ['https://www.instagram.com/p/CANAL1/']
		}
	};

	const supabase = {
		from(table) {
			if (table === 'groups') {
				return {
					update(payload) {
						return {
							eq() {
								groupRow = { ...groupRow, ...structuredClone(payload) };
								return Promise.resolve({ error: null });
							}
						};
					}
				};
			}
			// Taxonomy tables
			return {
				select() {
					return {
						eq() {
							return Promise.resolve({ data: [], error: null });
						}
					};
				},
				insert() {
					return Promise.resolve({ error: null });
				},
				delete() {
					return {
						eq() {
							return {
								in() {
									return Promise.resolve({ error: null });
								}
							};
						}
					};
				}
			};
		}
	};

	const serviceSupabase = {
		storage: {
			from() {
				return {
					async remove() {
						return { data: [], error: null };
					}
				};
			}
		}
	};

	const overlongCoverAlt = `Evening cyclists riding two abreast beside the Arizona Canal at twilight ${'with warm wheel lights '.repeat(8)}`;
	assert.ok(overlongCoverAlt.length > 150);

	const saveForm = new FormData();
	saveForm.set('name', 'Canal Cruisers');
	saveForm.set('city', 'Scottsdale');
	saveForm.set('state_region', 'AZ');
	saveForm.set('country', 'US');
	saveForm.set('social_instagram', 'canalcruisers');
	saveForm.set('social_instagram_posts', 'https://www.instagram.com/p/CANAL1/');
	saveForm.set('cover_photo_url', groupRow.cover_photo_url);
	saveForm.set('cover_photo_alt', overlongCoverAlt);

	const extracted = extractPresenceStudioFormValues(saveForm);
	assert.ok(
		extracted.profile.cover_photo_alt.length > 0 && extracted.profile.cover_photo_alt.length <= 150
	);

	const saveResult = await publishGroupPresence({
		slug: 'canal-cruisers',
		group: structuredClone(groupRow),
		groupId,
		supabase,
		form: saveForm,
		getSiteConfig: async () => buildDefaultGroupSiteConfig(groupRow),
		upsertSiteConfig: async (_gid, cfg) => cfg,
		getServiceSupabase: () => serviceSupabase,
		supabasePublicUrl: 'https://example.supabase.co'
	});
	assert.equal(saveResult.ok, true);
	assert.equal(groupRow.social_links.cover_photo_alt, extracted.profile.cover_photo_alt);
	assert.deepEqual(groupRow.social_links.instagram_posts, ['https://www.instagram.com/p/CANAL1/']);

	// Clearing cover photo removes cover_photo_alt while keeping real social links
	const clearForm = new FormData();
	clearForm.set('name', 'Canal Cruisers');
	clearForm.set('city', 'Scottsdale');
	clearForm.set('state_region', 'AZ');
	clearForm.set('country', 'US');
	clearForm.set('social_instagram', 'canalcruisers');
	clearForm.set('clear_cover', '1');
	clearForm.set('cover_photo_alt', 'Should be cleared when cover is removed');

	const clearResult = await publishGroupPresence({
		slug: 'canal-cruisers',
		group: structuredClone(groupRow),
		groupId,
		supabase,
		form: clearForm,
		getSiteConfig: async () => buildDefaultGroupSiteConfig(groupRow),
		upsertSiteConfig: async (_gid, cfg) => cfg,
		getServiceSupabase: () => serviceSupabase,
		supabasePublicUrl: 'https://example.supabase.co'
	});
	assert.equal(clearResult.ok, true);
	assert.equal(groupRow.cover_photo_url, null);
	assert.equal('cover_photo_alt' in (groupRow.social_links || {}), false);
	assert.equal(groupRow.social_links.instagram, 'https://www.instagram.com/canalcruisers');
});

test('SSR renders custom cover_photo_alt and "{groupName} cover" fallback on /groups/[slug], GroupHeroCard, and all 3 /[siteSlug] hero styles', async () => {
	mockPageState.url = new URL('https://3fp.org/groups/papago-pedalers');

	const baseGroup = {
		id: 'group-papago',
		slug: 'papago-pedalers',
		microsite_slug: 'papagopedalers',
		name: 'Papago Pedalers',
		tagline: 'Red rock loops at sunrise.',
		description: 'Friendly morning rides around Papago Park.',
		city: 'Phoenix',
		state_region: 'AZ',
		country: 'US',
		is_published: true,
		cover_photo_url: 'https://cdn.example.org/papago-cover.webp',
		logo_url: '',
		social_links: {
			instagram: 'https://www.instagram.com/papagopedalers',
			cover_photo_alt: 'Cyclists cresting Galvin Parkway beside Papago buttes'
		}
	};

	const customProfileRender = render(GroupProfilePage, {
		props: /** @type {any} */ ({
			data: {
				group: baseGroup,
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				group_news_posts: [],
				volunteer_events: [],
				rides: [],
				is_claimed: true,
				is_owner: false,
				can_edit: false
			}
		})
	});
	assert.match(
		customProfileRender.body,
		/alt="Cyclists cresting Galvin Parkway beside Papago buttes"/
	);
	assert.doesNotMatch(customProfileRender.body, /https:\/\/evil\.example|cover_photo_alt/);

	const fallbackGroup = {
		...baseGroup,
		social_links: { instagram: 'https://www.instagram.com/papagopedalers' }
	};
	const fallbackProfileRender = render(GroupProfilePage, {
		props: /** @type {any} */ ({
			data: {
				group: fallbackGroup,
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				group_news_posts: [],
				volunteer_events: [],
				rides: [],
				is_claimed: true,
				is_owner: false,
				can_edit: false
			}
		})
	});
	assert.match(fallbackProfileRender.body, /alt="Papago Pedalers cover"/);

	const heroCardRender = render(GroupHeroCard, {
		props: {
			group: baseGroup,
			contactLinks: buildContactLinks(baseGroup),
			primaryCta: null,
			canEdit: false
		}
	});
	assert.match(heroCardRender.body, /alt="Cyclists cresting Galvin Parkway beside Papago buttes"/);

	const fetchStub = async () => new Response(JSON.stringify({ data: [] }), { status: 200 });

	for (const heroStyle of ['immersive', 'bold', 'orbit']) {
		invalidateMicrositePageCache(baseGroup.id);
		mockPageState.url = new URL('https://3fp.org/papagopedalers');
		const siteConfig = syncSiteConfigWithCoreGroup(
			{
				...buildDefaultGroupSiteConfig(baseGroup),
				hero_style: heroStyle
			},
			baseGroup
		);
		const customDb = createMockSupabase({
			groups: [baseGroup],
			group_site_configs: [{ group_id: baseGroup.id, ...siteConfig }],
			group_x_group_types: [],
			group_x_audience_focuses: [],
			group_x_riding_disciplines: [],
			group_x_skill_levels: [],
			group_news_posts: [],
			group_asset_buckets: [],
			activity_events: [],
			volunteer_events: []
		});
		const customSite = await loadGroupMicrosite({
			siteSlug: 'papagopedalers',
			fetch: fetchStub,
			url: new URL('https://3fp.org/papagopedalers'),
			publicPathname: '/papagopedalers',
			isHostMounted: false,
			supabaseClient: customDb
		});
		const micrositeCustom = render(MicrositePage, {
			props: {
				data: { site: customSite }
			}
		});
		assert.match(
			micrositeCustom.body,
			/alt="Cyclists cresting Galvin Parkway beside Papago buttes"/,
			`expected custom cover alt in ${heroStyle} microsite hero`
		);

		const fallbackDb = createMockSupabase({
			groups: [fallbackGroup],
			group_site_configs: [{ group_id: fallbackGroup.id, ...siteConfig }],
			group_x_group_types: [],
			group_x_audience_focuses: [],
			group_x_riding_disciplines: [],
			group_x_skill_levels: [],
			group_news_posts: [],
			group_asset_buckets: [],
			activity_events: [],
			volunteer_events: []
		});
		invalidateMicrositePageCache(fallbackGroup.id);
		const fallbackSite = await loadGroupMicrosite({
			siteSlug: 'papagopedalers',
			fetch: fetchStub,
			url: new URL('https://3fp.org/papagopedalers'),
			publicPathname: '/papagopedalers',
			isHostMounted: false,
			supabaseClient: fallbackDb
		});
		const micrositeFallback = render(MicrositePage, {
			props: {
				data: { site: fallbackSite }
			}
		});
		assert.match(
			micrositeFallback.body,
			/alt="Papago Pedalers cover"/,
			`expected fallback cover alt in ${heroStyle} microsite hero`
		);
	}
});

test('/groups/new SSR omits hidden AI profile inputs, renders unified Contact & Links on reload, and does not mount <form> when signed out', () => {
	mockPageState.url = new URL('https://3fp.org/groups/new');

	const signedOutRendered = render(NewGroupPage, {
		props: {
			data: {
				groupsNavUser: null,
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: []
			},
			form: null
		}
	});
	assert.match(signedOutRendered.body, /Sign in to add a cycling group/);
	assert.match(signedOutRendered.body, /Browse groups/);
	assert.equal(
		signedOutRendered.body.includes('<form'),
		false,
		'signed-out /groups/new must not mount <form> in the DOM'
	);

	const rendered = render(NewGroupPage, {
		props: {
			data: {
				groupsNavUser: { id: 'user-owner-1', email: 'owner@example.org' },
				group_types: [{ id: 1, name: 'Riding Club' }],
				audience_focuses: [{ id: 1, name: 'All Riders' }],
				riding_disciplines: [{ id: 1, name: 'Road' }],
				skill_levels: [{ id: 1, name: 'Casual' }]
			},
			form: {
				error:
					'Possible duplicate group found. Review the matches below, then confirm override to create anyway.',
				needs_duplicate_override: true,
				duplicate_candidates: [
					{
						id: 'dup-1',
						slug: 'mesa-morning-velo',
						name: 'Mesa Morning Velo',
						city: 'Mesa',
						state_region: 'AZ',
						country: 'US',
						duplicate_reason: 'exact name match, same city'
					}
				],
				values: {
					name: 'Mesa Morning Velo',
					slug: 'mesa-morning-velo',
					city: 'Mesa',
					state_region: 'AZ',
					country: 'US',
					website_url: 'https://mesamorningvelo.example.org',
					cover_photo_url: 'https://cdn.example.org/mesa-cover.webp',
					cover_photo_alt: 'Morning riders lined up on Main Street in Mesa',
					social_links: JSON.stringify({
						instagram: 'https://www.instagram.com/mesamorningvelo',
						facebook: 'https://facebook.com/mesamorningvelo',
						discord: 'https://discord.gg/mesavelo',
						cover_photo_alt: 'Morning riders lined up on Main Street in Mesa'
					})
				}
			}
		}
	});

	const html = rendered.body;
	const formStartIdx = html.indexOf('<form method="POST"');
	const formEndIdx = html.lastIndexOf('</form>');
	const duplicatesIdx = html.indexOf('Possible Duplicates');
	const identityIdx = html.indexOf('id="identity-heading"');
	const coverPhotoIdx = html.indexOf('id="cover-art-heading"');
	const contactIdx = html.indexOf('id="contact-heading"');
	const autofillBtnIdx = html.indexOf('Autofill from Links');

	assert.ok(formStartIdx >= 0 && formEndIdx > formStartIdx, 'expected <form method="POST">');
	assert.equal(
		html.includes('Optional: AI Autofill'),
		false,
		'Optional: AI Autofill banner must be removed from /groups/new'
	);
	assert.equal(
		html.includes('id="aiInstagram"') ||
			html.includes('id="aiFacebook"') ||
			html.includes('id="aiWebsite"'),
		false,
		'duplicate AI lookup inputs must be absent from /groups/new'
	);
	assert.ok(
		duplicatesIdx > formStartIdx && duplicatesIdx < identityIdx,
		'Possible Duplicates must appear inside <form method="POST"> before 01 Identity'
	);
	assert.ok(identityIdx < coverPhotoIdx, '02 Cover Photo must remain after 01 Identity');
	assert.ok(
		contactIdx > coverPhotoIdx && autofillBtnIdx > contactIdx && autofillBtnIdx < formEndIdx,
		'Autofill from Links must sit inside 04 Contact & Links within <form method="POST">'
	);

	for (const removedName of [
		'suggested_website_url',
		'membership_info',
		'specific_meeting_point_address',
		'service_area_description',
		'activity_frequency',
		'typical_activity_day_time',
		'logo_url',
		'ai_instagram',
		'ai_facebook',
		'ai_website'
	]) {
		assert.equal(
			html.includes(`name="${removedName}"`),
			false,
			`expected removed input name="${removedName}" to be absent from /groups/new`
		);
	}

	assert.match(html, /name="website_url"[^>]*value="https:\/\/mesamorningvelo\.example\.org"/);
	assert.match(
		html,
		/name="cover_photo_alt"[^>]*value="Morning riders lined up on Main Street in Mesa"/
	);
	assert.match(html, /name="social_links"[^>]*discord\.gg\/mesavelo/);
	assert.match(html, /data-social-row="instagram"/);
	assert.match(html, /data-social-row="facebook"/);
	assert.match(html, /data-social-row="discord"/);
});

test('/api/ai/enrich-group supports optional scope="create" while keeping full schema default', () => {
	const enrichSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/api/ai/enrich-group/+server.js'),
		'utf8'
	);
	assert.match(enrichSource, /function normalizeEnrichScope/);
	assert.match(enrichSource, /CREATE_EXCLUDED_FIELDS/);
	assert.match(enrichSource, /CREATE_RESPONSE_SCHEMA/);
	assert.match(enrichSource, /CREATE_NARRATIVE_RESPONSE_SCHEMA/);
	assert.match(enrichSource, /scope !== 'create' && fields\.logo_url/);
});

test('unpublished non-flagship microsite throws HTTP 404 while unpublished flagship /3feetplease returns HTTP 200', async () => {
	const db = createMockSupabase({
		groups: [
			{
				id: 'group-unpub-club',
				slug: 'sonoran-night-riders',
				microsite_slug: 'sonorannightriders',
				name: 'Sonoran Night Riders',
				city: 'Tucson',
				state_region: 'AZ',
				country: 'US',
				is_published: false,
				social_links: {}
			},
			{
				id: 'group-flagship-3fp',
				slug: '3-feet-please',
				microsite_slug: '3feetplease',
				name: '3 Feet Please',
				city: 'Phoenix',
				state_region: 'AZ',
				country: 'US',
				is_published: false,
				social_links: {}
			}
		],
		group_site_configs: [],
		group_x_group_types: [],
		group_x_audience_focuses: [],
		group_x_riding_disciplines: [],
		group_x_skill_levels: [],
		group_news_posts: [],
		group_asset_buckets: [],
		activity_events: [],
		volunteer_events: []
	});

	mockRuntime.serviceSupabase = db;
	mockRuntime.requestSupabase = db;

	const fetchStub = async () => new Response(JSON.stringify({ data: [] }), { status: 200 });

	const unpubResult = await loadGroupMicrosite({
		siteSlug: 'sonorannightriders',
		fetch: fetchStub,
		url: new URL('https://3fp.org/sonorannightriders'),
		publicPathname: '/sonorannightriders',
		isHostMounted: false,
		supabaseClient: db
	});
	assert.equal(unpubResult, null);

	await assert.rejects(
		async () => {
			await loadMicrositeLayout(
				/** @type {any} */ ({
					params: { siteSlug: 'sonorannightriders' },
					fetch: fetchStub,
					url: new URL('https://3fp.org/sonorannightriders'),
					locals: {},
					setHeaders() {},
					supabaseClient: db
				})
			);
		},
		(/** @type {any} */ err) => {
			assert.equal(err.status, 404);
			return true;
		}
	);

	const flagshipLayout = await loadMicrositeLayout(
		/** @type {any} */ ({
			params: { siteSlug: '3feetplease' },
			fetch: fetchStub,
			url: new URL('https://3fp.org/3feetplease'),
			locals: {},
			setHeaders() {},
			supabaseClient: db
		})
	);
	assert.equal(flagshipLayout.isMicrosite, true);
	assert.equal(flagshipLayout.site.group.slug, '3-feet-please');
});

test('loadOwnedGroups, /groups/my loader, Presence Studio republish action, and unpublished management/preview views guard dead links and expose Republish Group', async () => {
	// 1. loadOwnedGroups and /groups/my/+page.server.js preserve is_published: false
	const fetchStub = async (input) => {
		const url = new URL(String(input), 'https://3fp.org');
		if (url.pathname.endsWith('/api/v1/group-members')) {
			return new Response(JSON.stringify({ data: [{ group_id: 'group-unpub-1' }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (url.pathname.endsWith('/api/v1/groups')) {
			const selectParam = url.searchParams.get('select') || '';
			assert.match(selectParam, /\bis_published\b/);
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'group-unpub-1',
							slug: 'hidden-spokes',
							name: 'Hidden Spokes',
							tagline: 'Draft club awaiting launch',
							city: 'Flagstaff',
							state_region: 'AZ',
							country: 'US',
							logo_url: '',
							cover_photo_url: 'https://cdn.example.org/hidden-cover.webp',
							social_links: { cover_photo_alt: 'Pine trail riders in Flagstaff' },
							is_published: false
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};

	const navOwned = await loadOwnedGroups(fetchStub, 'user-owner-7');
	assert.equal(navOwned.length, 1);
	assert.equal(navOwned[0].is_published, false);

	mockRuntime.session = {
		accessToken: 'token-owner-7',
		user: { id: 'user-owner-7' },
		verified: true
	};
	const myGroupsData = await loadMyGroupsPage({
		fetch: fetchStub,
		cookies: {},
		parent: async () => ({ groupsNavUser: { id: 'user-owner-7' } }),
		url: new URL('https://3fp.org/groups/my')
	});
	assert.equal(myGroupsData.ownedGroups[0].is_published, false);

	// 2. Presence Studio republish action sets is_published: true and redirects safely
	const db = createMockSupabase({
		groups: [
			{
				id: 'group-unpub-1',
				slug: 'hidden-spokes',
				name: 'Hidden Spokes',
				is_published: false
			}
		],
		profiles: [{ user_id: 'user-owner-7', email: 'owner@example.org', admin: false }],
		group_members: [{ group_id: 'group-unpub-1', user_id: 'user-owner-7', role: 'owner' }]
	});
	mockRuntime.requestSupabase = db;
	mockRuntime.serviceSupabase = db;

	await assert.rejects(
		async () => {
			await presenceActions.republish({
				params: { slug: 'hidden-spokes' },
				request: buildFormRequest(
					'https://3fp.org/groups/hidden-spokes/manage/presence?/republish',
					{
						return_to: '/groups/my'
					}
				),
				cookies: {}
			});
		},
		(/** @type {any} */ redirectObj) => {
			assert.equal(redirectObj.status, 303);
			assert.equal(redirectObj.location, '/groups/my');
			return true;
		}
	);
	assert.equal(db.tables.groups[0].is_published, true);

	// Unsafe external return_to falls back to /groups/{slug}/manage/presence?republished=1
	db.tables.groups[0].is_published = false;
	await assert.rejects(
		async () => {
			await presenceActions.republish({
				params: { slug: 'hidden-spokes' },
				request: buildFormRequest(
					'https://3fp.org/groups/hidden-spokes/manage/presence?/republish',
					{
						return_to: '//evil.example/phish'
					}
				),
				cookies: {}
			});
		},
		(/** @type {any} */ redirectObj) => {
			assert.equal(redirectObj.status, 303);
			assert.equal(redirectObj.location, '/groups/hidden-spokes/manage/presence?republished=1');
			return true;
		}
	);
	assert.equal(db.tables.groups[0].is_published, true);

	// 3. SSR assertions across /groups/my, manage/+layout, manage/+page, presence/+page, and GroupSitePreview when unpublished
	const unpublishedGroup = {
		id: 'group-unpub-1',
		slug: 'hidden-spokes',
		microsite_slug: 'hiddenspokes',
		name: 'Hidden Spokes',
		tagline: 'Draft club awaiting launch',
		description: 'Mountain town rides in Flagstaff.',
		city: 'Flagstaff',
		state_region: 'AZ',
		country: 'US',
		logo_url: '',
		cover_photo_url: 'https://cdn.example.org/hidden-cover.webp',
		social_links: { cover_photo_alt: 'Pine trail riders in Flagstaff' },
		is_published: false,
		preferred_cta_kind: 'strava',
		preferred_cta_label: '',
		preferred_cta_url: ''
	};

	mockPageState.url = new URL('https://3fp.org/groups/my');
	const myGroupsHtml = render(MyGroupsPage, {
		props: /** @type {any} */ ({
			data: { currentUser: { id: 'user-owner-7' }, ownedGroups: [unpublishedGroup] }
		})
	}).body;
	assert.doesNotMatch(myGroupsHtml, /href="\/groups\/hidden-spokes"/);
	assert.match(myGroupsHtml, /Unpublished/);
	assert.match(myGroupsHtml, /Republish Group/);
	assert.match(myGroupsHtml, /action="\/groups\/hidden-spokes\/manage\/presence\?\/republish"/);
	assert.match(myGroupsHtml, /alt="Pine trail riders in Flagstaff"/);

	mockPageState.url = new URL('https://3fp.org/groups/hidden-spokes/manage');
	const manageLayoutHtml = render(ManageGroupLayout, {
		props: {
			data: {
				group: unpublishedGroup,
				can_edit: true,
				can_manage_group: true,
				can_manage_social: true,
				pending_sponsorship_count: 0
			},
			children: () => ''
		}
	}).body;
	assert.doesNotMatch(manageLayoutHtml, /href="\/groups\/hidden-spokes"/);
	assert.equal((manageLayoutHtml.match(/>Unpublished</g) || []).length, 1);
	assert.equal((manageLayoutHtml.match(/Republish Group/g) || []).length, 1);

	const managePageHtml = render(ManageGroupPage, {
		props: {
			data: {
				group: unpublishedGroup,
				can_edit: true,
				can_manage_group: true,
				can_manage_social: true,
				sponsorship_requests: [],
				asset_summary: { buckets: 0, assets: 0 }
			}
		}
	}).body;
	assert.doesNotMatch(managePageHtml, /href="\/groups\/hidden-spokes"/);
	assert.doesNotMatch(managePageHtml, /href="\/volunteer\/groups\/hidden-spokes"/);
	assert.match(managePageHtml, /Republish Group/);

	const previewHtml = render(GroupSitePreview, {
		props: {
			groupSlug: 'hidden-spokes',
			previewUrl: 'https://3fp.org/hiddenspokes',
			mode: 'website',
			isPublished: false,
			isFlagship: false
		}
	}).body;
	assert.doesNotMatch(previewHtml, /<iframe/);
	assert.doesNotMatch(previewHtml, />Open</);
	assert.match(previewHtml, /Custom website is currently hidden/);
	assert.doesNotMatch(previewHtml, /Republish Group/);

	mockPageState.url = new URL('https://3fp.org/groups/hidden-spokes/manage/presence');
	const defaultSiteConfig = buildDefaultGroupSiteConfig(unpublishedGroup);
	const presenceHtml = render(PresenceStudioPage, {
		props: /** @type {any} */ ({
			data: {
				group: unpublishedGroup,
				is_admin: false,
				can_manage_social: true,
				sponsorship_requests: [],
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				selected: {
					group_type_ids: [],
					audience_focus_ids: [],
					riding_discipline_ids: [],
					skill_level_ids: []
				},
				owners: [],
				pending_invites: [],
				owner_invite_ttl_minutes: 60,
				currentUserId: 'user-owner-7',
				saved: false,
				republished: false,
				initialView: 'profile',
				stripe_return: { status: '', reason: '' },
				domain_return: null,
				stripe_billing_guard: { canDeleteOrDisconnect: true, blockingReasons: [] },
				siteConfig: syncSiteConfigWithCoreGroup(defaultSiteConfig, unpublishedGroup),
				micrositeSlug: 'hiddenspokes',
				micrositeUrl: 'https://3fp.org/hiddenspokes',
				recommendedSiteTemplateId: 'community',
				domains: [],
				domainOrders: [],
				customDomainIngressEnabled: false
			},
			form: null
		})
	}).body;
	assert.doesNotMatch(presenceHtml, /href="\/groups\/hidden-spokes"/);
	assert.doesNotMatch(presenceHtml, /href="#"/);
	assert.match(presenceHtml, /Directory: Unpublished/);
	assert.match(presenceHtml, /Website: Unpublished/);
	assert.doesNotMatch(presenceHtml, /Republish Group/);
	assert.doesNotMatch(presenceHtml, /Directory Preview/);
	assert.doesNotMatch(presenceHtml, /Website Preview/);
	assert.match(presenceHtml, /Show Live Preview/);

	// Publishing tab renders Allow search engine indexing disabled with hidden-group notice
	const presencePublishingHtml = render(PresenceStudioPage, {
		props: /** @type {any} */ ({
			data: {
				group: unpublishedGroup,
				is_admin: false,
				can_manage_social: true,
				sponsorship_requests: [],
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				selected: {
					group_type_ids: [],
					audience_focus_ids: [],
					riding_discipline_ids: [],
					skill_level_ids: []
				},
				owners: [],
				pending_invites: [],
				owner_invite_ttl_minutes: 60,
				currentUserId: 'user-owner-7',
				saved: false,
				republished: false,
				initialView: 'more',
				stripe_return: { status: '', reason: '' },
				domain_return: null,
				stripe_billing_guard: { canDeleteOrDisconnect: true, blockingReasons: [] },
				siteConfig: syncSiteConfigWithCoreGroup(defaultSiteConfig, unpublishedGroup),
				micrositeSlug: 'hiddenspokes',
				micrositeUrl: 'https://3fp.org/hiddenspokes',
				recommendedSiteTemplateId: 'community',
				domains: [],
				domainOrders: [],
				customDomainIngressEnabled: false
			},
			form: null
		})
	}).body;
	assert.match(presencePublishingHtml, /Allow search engine indexing/);
	assert.match(presencePublishingHtml, /This group is currently unpublished/);

	// Theme & Style tab seeds all four color pickers via normalizePalette instead of empty strings
	const presenceAppearanceHtml = render(PresenceStudioPage, {
		props: /** @type {any} */ ({
			data: {
				group: unpublishedGroup,
				is_admin: false,
				can_manage_social: true,
				sponsorship_requests: [],
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				selected: {
					group_type_ids: [],
					audience_focus_ids: [],
					riding_discipline_ids: [],
					skill_level_ids: []
				},
				owners: [],
				pending_invites: [],
				owner_invite_ttl_minutes: 60,
				currentUserId: 'user-owner-7',
				saved: false,
				republished: false,
				initialView: 'appearance',
				stripe_return: { status: '', reason: '' },
				domain_return: null,
				stripe_billing_guard: { canDeleteOrDisconnect: true, blockingReasons: [] },
				siteConfig: syncSiteConfigWithCoreGroup(defaultSiteConfig, unpublishedGroup),
				micrositeSlug: 'hiddenspokes',
				micrositeUrl: 'https://3fp.org/hiddenspokes',
				recommendedSiteTemplateId: 'community',
				domains: [],
				domainOrders: [],
				customDomainIngressEnabled: false
			},
			form: null
		})
	}).body;
	const colorInputs = presenceAppearanceHtml.match(/<input[^>]*type="color"[^>]*>/g) || [];
	assert.equal(colorInputs.length, 4);
	for (const inputTag of colorInputs) {
		assert.match(inputTag, /value="#[0-9A-Fa-f]{6}"/);
		assert.doesNotMatch(inputTag, /value="#000000"/);
	}
});

test('loadOwnedGroups includes role=admin managers and /groups/my gates Republish Group to owners and site admins', async () => {
	const fetchStub = async (input) => {
		const url = new URL(String(input), 'https://3fp.org');
		if (url.pathname.endsWith('/api/v1/group-members')) {
			assert.equal(url.searchParams.get('role'), 'in.(owner,admin)');
			assert.match(url.searchParams.get('select') || '', /\brole\b/);
			return new Response(
				JSON.stringify({
					data: [
						{ group_id: 'group-admin-1', role: 'admin' },
						{ group_id: 'group-owner-2', role: 'owner' }
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (url.pathname.endsWith('/api/v1/groups')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'group-admin-1',
							slug: 'co-managed-club',
							name: 'Co-Managed Club',
							is_published: false
						},
						{
							id: 'group-owner-2',
							slug: 'owned-club',
							name: 'Owned Club',
							is_published: false
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};

	const loaded = await loadOwnedGroups(fetchStub, 'user-co-manager');
	assert.equal(loaded.length, 2);
	assert.equal(loaded.find((g) => g.slug === 'co-managed-club')?.is_owner, false);
	assert.equal(loaded.find((g) => g.slug === 'owned-club')?.is_owner, true);

	mockRuntime.session = {
		accessToken: 'token-co-manager',
		user: { id: 'user-co-manager' },
		verified: true
	};
	const myGroupsData = await loadMyGroupsPage({
		fetch: fetchStub,
		cookies: {},
		parent: async () => ({ groupsNavUser: { id: 'user-co-manager' } }),
		url: new URL('https://3fp.org/groups/my')
	});
	assert.equal(myGroupsData.ownedGroups.find((g) => g.slug === 'co-managed-club')?.is_owner, false);
	assert.equal(myGroupsData.ownedGroups.find((g) => g.slug === 'owned-club')?.is_owner, true);

	mockPageState.url = new URL('https://3fp.org/groups/my');
	const adminOnlyHtml = render(MyGroupsPage, {
		props: /** @type {any} */ ({
			data: {
				currentUser: { id: 'user-co-manager' },
				isAdmin: false,
				ownedGroups: myGroupsData.ownedGroups
			}
		})
	}).body;
	// Only the owned unpublished group renders Republish Group; the admin-only unpublished group omits it
	assert.doesNotMatch(
		adminOnlyHtml,
		/action="\/groups\/co-managed-club\/manage\/presence\?\/republish"/
	);
	assert.match(adminOnlyHtml, /action="\/groups\/owned-club\/manage\/presence\?\/republish"/);
	assert.match(adminOnlyHtml, /href="\/groups\/co-managed-club\/manage"/);

	// Site admins can republish any unpublished group
	const siteAdminHtml = render(MyGroupsPage, {
		props: /** @type {any} */ ({
			data: {
				currentUser: { id: 'user-site-admin' },
				isAdmin: true,
				ownedGroups: [myGroupsData.ownedGroups.find((g) => g.slug === 'co-managed-club')]
			}
		})
	}).body;
	assert.match(siteAdminHtml, /action="\/groups\/co-managed-club\/manage\/presence\?\/republish"/);
});

test('GroupSiteBlockEditor replaces duplicate custom-page hero inputs with a read-only note', () => {
	const group = {
		id: 'group-subpage',
		slug: 'desert-spokes',
		name: 'Desert Spokes',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		social_links: {}
	};
	const subpage = {
		id: 'routes',
		slug: 'routes',
		title: 'Local Routes',
		nav_label: 'Routes',
		description: 'Flat canal loops.',
		is_home: false,
		show_in_nav: true,
		blocks: [{ id: 'site-hero', type: 'hero', eyebrow: 'Welcome', title: '', body: '' }]
	};
	const html = render(GroupSiteBlockEditor, {
		props: {
			blocks: subpage.blocks,
			config: buildDefaultGroupSiteConfig(group),
			group,
			page: subpage
		}
	}).body;
	assert.match(html, /Page title and introduction are managed in the page bar above/);
	assert.doesNotMatch(html, /<span>Page title<\/span>/);
	assert.doesNotMatch(html, /<span>Page introduction<\/span>/);
});

test('GroupSiteBlockEditor references AI & Extras instead of stale Details tab in sponsor block warnings', () => {
	const group = {
		id: 'group-sponsors',
		slug: 'tempe-riders',
		name: 'Tempe Riders',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		social_links: {}
	};
	const siteConfig = {
		...buildDefaultGroupSiteConfig(group),
		sponsor_items: []
	};
	const blocks = [
		{
			id: 'sponsors-block-1',
			type: 'sponsors',
			visible: true,
			eyebrow: 'Partners',
			heading: 'Community Sponsors',
			body: ''
		}
	];

	const html = render(GroupSiteBlockEditor, {
		props: {
			blocks,
			group,
			siteConfig,
			sponsorItems: [],
			faqItems: []
		}
	}).body;
	assert.match(html, /AI &amp; Extras/);
	assert.doesNotMatch(html, /Add sponsor cards in Details/);
	assert.doesNotMatch(html, /go to the\s*<strong[^>]*>Details<\/strong>\s*tab/);
});

test('meetup and other social links render on public profile, GroupHeroCard, microsite home/join, and pre-populate in Presence Studio', () => {
	const adirondackGroup = {
		id: 'group-adk-velo',
		slug: 'adirondack-velo-club-ny',
		microsite_slug: 'adirondackveloclubny',
		name: 'Adirondack Velo Club',
		tagline: 'Road and gravel group rides in Saratoga Springs',
		description: 'Weekly no-drop and tempo rides across the Adirondack foothills.',
		city: 'Saratoga Springs',
		state_region: 'NY',
		country: 'US',
		website_url: null,
		public_contact_email: null,
		public_phone_number: null,
		is_published: true,
		social_links: {
			other: 'https://groups.google.com/forum/#!forum/adkveloclub',
			meetup: 'https://www.meetup.com/adirondack-velo-club',
			cover_photo_alt: 'Riders rolling through Saratoga Springs'
		}
	};

	const extracted = extractSocialLinks(adirondackGroup);
	assert.deepEqual(extracted, [
		{ key: 'other', href: 'https://groups.google.com/forum/#!forum/adkveloclub' },
		{ key: 'meetup', href: 'https://www.meetup.com/adirondack-velo-club' }
	]);

	// Unsafe schemes are stripped during extraction
	assert.deepEqual(
		extractSocialLinks({
			name: 'Unsafe Club',
			social_links: {
				other: 'javascript:alert(1)',
				meetup: 'data:text/html,hi'
			}
		}),
		[]
	);

	assert.equal(CONTACT_LABELS.meetup, 'Meetup');
	assert.equal(CONTACT_LABELS.other, 'Other Link');
	assert.ok(CONTACT_ICON_MAP.meetup);
	assert.ok(CONTACT_ICON_MAP.other);
	assert.ok(CTA_ICON_MAP.meetup);
	assert.ok(CTA_ICON_MAP.other);

	const contactLinks = buildContactLinks(adirondackGroup);
	assert.equal(contactLinks.length, 2);
	assert.equal(contactLinks[0].ariaLabel, 'Adirondack Velo Club Other Link');
	assert.equal(contactLinks[1].ariaLabel, 'Adirondack Velo Club Meetup');

	// Primary CTA fallback selects Meetup before Other Link when both exist, and Other Link when only Other Link exists
	const ctaBoth = selectPrimaryCta(adirondackGroup, contactLinks);
	assert.equal(ctaBoth?.key, 'meetup');
	assert.equal(ctaBoth?.label, 'Meetup');

	const onlyOtherGroup = {
		...adirondackGroup,
		social_links: { other: 'https://groups.google.com/forum/#!forum/adkveloclub' }
	};
	const onlyOtherLinks = buildContactLinks(onlyOtherGroup);
	const ctaOtherOnly = selectPrimaryCta(onlyOtherGroup, onlyOtherLinks);
	assert.equal(ctaOtherOnly?.key, 'other');
	assert.equal(ctaOtherOnly?.label, 'Other Link');
	assert.equal(ctaOtherOnly?.href, 'https://groups.google.com/forum/#!forum/adkveloclub');

	// GroupHeroCard SSR renders group-scoped aria-labels and titles for Meetup and Other Link
	const heroHtml = render(GroupHeroCard, {
		props: {
			group: adirondackGroup,
			contactLinks,
			primaryCta: ctaOtherOnly
		}
	}).body;
	assert.match(heroHtml, /aria-label="Adirondack Velo Club Other Link"/);
	assert.match(heroHtml, /aria-label="Adirondack Velo Club Meetup"/);
	assert.match(heroHtml, /title="Other Link"/);
	assert.match(heroHtml, /title="Meetup"/);

	// Microsite home and /join SSR render Meetup and Other Link in Contact sections
	const baseSiteConfig = {
		...buildDefaultGroupSiteConfig(adirondackGroup),
		sections: { join: true, contact: true },
		site_pages: [
			{
				id: 'home',
				is_home: true,
				title: 'Home',
				blocks: [{ type: 'hero' }, { type: 'contact' }]
			}
		]
	};
	const sitePayload = {
		group: adirondackGroup,
		siteConfig: baseSiteConfig,
		basePath: '/adirondackveloclubny',
		contactLinks: contactLinks.map(({ key, href }) => ({ key, href })),
		rides: [],
		widgetRides: [],
		volunteerEvents: [],
		newsPosts: [],
		photoBucket: { image_assets: [] },
		instagramPosts: [],
		sponsorItems: [],
		faqItems: [],
		trust: { isClaimed: false, ownerCount: 0 }
	};

	const micrositeHomeHtml = render(MicrositePage, {
		props: { data: { site: sitePayload, currentPage: baseSiteConfig.site_pages[0] } }
	}).body;
	assert.match(micrositeHomeHtml, /https:\/\/groups\.google\.com\/forum\/#!forum\/adkveloclub/);
	assert.match(micrositeHomeHtml, /https:\/\/www\.meetup\.com\/adirondack-velo-club/);
	assert.match(micrositeHomeHtml, />Other Link</);
	assert.match(micrositeHomeHtml, />Meetup</);

	const micrositeJoinHtml = render(MicrositeJoinPage, {
		props: { data: { site: sitePayload } }
	}).body;
	assert.match(micrositeJoinHtml, /https:\/\/groups\.google\.com\/forum\/#!forum\/adkveloclub/);
	assert.match(micrositeJoinHtml, /https:\/\/www\.meetup\.com\/adirondack-velo-club/);
	assert.match(micrositeJoinHtml, />Other Link</);
	assert.match(micrositeJoinHtml, />Meetup</);

	// Presence Studio SSR pre-populates Meetup and Other Link inputs
	const presenceHtml = render(PresenceStudioPage, {
		props: {
			data: /** @type {any} */ ({
				group: adirondackGroup,
				siteConfig: baseSiteConfig,
				availableGroups: [adirondackGroup],
				owners: [],
				selected: {
					group_type_ids: [],
					audience_focus_ids: [],
					riding_discipline_ids: [],
					skill_level_ids: []
				},
				group_types: [],
				audience_focuses: [],
				riding_disciplines: [],
				skill_levels: [],
				initialView: 'profile',
				previewPath: '/adirondackveloclubny',
				directoryPreviewPath: '/groups/adirondack-velo-club-ny'
			}),
			form: null
		}
	}).body;
	assert.match(presenceHtml, /id="studio-social_meetup"/);
	assert.match(presenceHtml, /id="studio-social_other"/);
	assert.match(presenceHtml, /value="https:\/\/www\.meetup\.com\/adirondack-velo-club"/);
	assert.match(presenceHtml, /value="https:\/\/groups\.google\.com\/forum\/#!forum\/adkveloclub"/);
});

test('publishGroupPresence retains other, meetup, cover_photo_alt, instagram_posts, and unknown non-reserved keys when publishing unrelated fields', async () => {
	const groupId = 'group-presence-preserve-socials';
	let groupRow = {
		id: groupId,
		slug: 'adirondack-velo-club-ny',
		microsite_slug: 'adirondackveloclubny',
		name: 'Adirondack Velo Club',
		tagline: 'Original tagline',
		description: 'Original description',
		city: 'Saratoga Springs',
		state_region: 'NY',
		country: 'US',
		logo_url: null,
		cover_photo_url:
			'https://example.supabase.co/storage/v1/object/public/storage/groups/adk/cover.webp',
		social_links: {
			other: 'https://groups.google.com/forum/#!forum/adkveloclub',
			meetup: 'https://www.meetup.com/adirondack-velo-club',
			legacy_forum: 'https://forum.example.org/adk',
			cover_photo_alt: 'Riders climbing in the Adirondacks',
			instagram_posts: ['https://www.instagram.com/p/ADK123/']
		}
	};

	const supabase = {
		from(table) {
			if (table === 'groups') {
				return {
					update(payload) {
						return {
							eq() {
								groupRow = { ...groupRow, ...structuredClone(payload) };
								return Promise.resolve({ error: null });
							}
						};
					}
				};
			}
			return {
				select() {
					return {
						eq() {
							return Promise.resolve({ data: [], error: null });
						}
					};
				},
				insert() {
					return Promise.resolve({ error: null });
				},
				delete() {
					return {
						eq() {
							return {
								in() {
									return Promise.resolve({ error: null });
								}
							};
						}
					};
				}
			};
		}
	};

	const serviceSupabase = {
		storage: {
			from() {
				return {
					async remove() {
						return { data: [], error: null };
					}
				};
			}
		}
	};

	// 1. Publishing an unrelated field (tagline) without submitting social_* inputs retains all existing social_links keys
	const partialForm = new FormData();
	partialForm.set('name', groupRow.name);
	partialForm.set('tagline', 'Updated Saratoga Springs rides');
	partialForm.set('city', 'Saratoga Springs');
	partialForm.set('state_region', 'NY');
	partialForm.set('country', 'US');
	partialForm.set('microsite_slug', 'adirondackveloclubny');

	const partialRes = await publishGroupPresence({
		form: partialForm,
		group: structuredClone(groupRow),
		groupId,
		slug: groupRow.slug,
		supabase,
		getSiteConfig: async () => buildDefaultGroupSiteConfig(groupRow),
		upsertSiteConfig: async (_gid, cfg) => cfg,
		getServiceSupabase: () => serviceSupabase,
		supabasePublicUrl: 'https://example.supabase.co'
	});
	assert.equal(partialRes.ok, true);
	assert.deepEqual(groupRow.social_links, {
		other: 'https://groups.google.com/forum/#!forum/adkveloclub',
		meetup: 'https://www.meetup.com/adirondack-velo-club',
		legacy_forum: 'https://forum.example.org/adk',
		cover_photo_alt: 'Riders climbing in the Adirondacks',
		instagram_posts: ['https://www.instagram.com/p/ADK123/']
	});

	// 2. Explicitly clearing social_meetup removes meetup while keeping other, legacy_forum, cover_photo_alt, and instagram_posts
	const clearMeetupForm = new FormData();
	clearMeetupForm.set('name', groupRow.name);
	clearMeetupForm.set('tagline', 'Updated Saratoga Springs rides');
	clearMeetupForm.set('city', 'Saratoga Springs');
	clearMeetupForm.set('state_region', 'NY');
	clearMeetupForm.set('country', 'US');
	clearMeetupForm.set('microsite_slug', 'adirondackveloclubny');
	clearMeetupForm.set('social_meetup', '');
	clearMeetupForm.set('social_other', 'https://groups.google.com/forum/#!forum/adkveloclub');

	const clearRes = await publishGroupPresence({
		form: clearMeetupForm,
		group: structuredClone(groupRow),
		groupId,
		slug: groupRow.slug,
		supabase,
		getSiteConfig: async () => buildDefaultGroupSiteConfig(groupRow),
		upsertSiteConfig: async (_gid, cfg) => cfg,
		getServiceSupabase: () => serviceSupabase,
		supabasePublicUrl: 'https://example.supabase.co'
	});
	assert.equal(clearRes.ok, true);
	assert.deepEqual(groupRow.social_links, {
		other: 'https://groups.google.com/forum/#!forum/adkveloclub',
		legacy_forum: 'https://forum.example.org/adk',
		cover_photo_alt: 'Riders climbing in the Adirondacks',
		instagram_posts: ['https://www.instagram.com/p/ADK123/']
	});
});
