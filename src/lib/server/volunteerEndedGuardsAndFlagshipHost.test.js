import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { MAIN_ORG_GROUP_ID, MAIN_ORG_GROUP_SLUG, MAIN_ORG_NAME } from '#lib/donations/constants.js';
import {
	THREE_FEET_PLEASE_PUBLIC_HOST_HREF,
	isThreeFeetPleaseGroup,
	isThreeFeetPleaseGroupId,
	resolveFlagshipPublicHostGroup
} from '#lib/microsites/threeFeetPlease.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any>, state: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/volunteer'),
	data: {},
	state: {}
};

globalThis.__VOL_ENDED_PAGE__ = mockPageState;

registerHooks({
	resolve(rawSpecifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(rawSpecifier, context);
		}
		const specifier = rawSpecifier.startsWith('$lib/')
			? `#lib/${rawSpecifier.slice('$lib/'.length)}`
			: rawSpecifier;
		if (specifier === '$app/state') {
			return { url: 'virtual:vol-ended-app-state', shortCircuit: true };
		}
		if (specifier === '$app/stores') {
			return { url: 'virtual:vol-ended-app-stores', shortCircuit: true };
		}
		if (specifier === '$app/forms') {
			return { url: 'virtual:vol-ended-app-forms', shortCircuit: true };
		}
		if (specifier === '$app/environment' || specifier === '$app/env') {
			return { url: 'virtual:vol-ended-app-env', shortCircuit: true };
		}
		if (
			specifier === '$app/env/public' ||
			specifier === '$app/env/private' ||
			specifier.startsWith('$env/')
		) {
			return { url: 'virtual:vol-ended-app-env-vars', shortCircuit: true };
		}
		if (specifier === '$app/navigation') {
			return { url: 'virtual:vol-ended-app-navigation', shortCircuit: true };
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return { url: 'virtual:vol-ended-supabase-server', shortCircuit: true };
		}
		if (specifier === '#lib/supabaseClient' || specifier === '#lib/supabaseClient.js') {
			return { url: 'virtual:vol-ended-supabase-browser', shortCircuit: true };
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return { url: 'virtual:vol-ended-session', shortCircuit: true };
		}
		if (specifier.startsWith('#lib/')) {
			const relPath = specifier.slice('#lib/'.length);
			if (path.extname(relPath)) {
				const direct = path.join(repoRoot, 'src/lib', relPath);
				if (fs.existsSync(direct)) {
					return { url: pathToFileURL(direct).href, shortCircuit: true };
				}
			} else {
				for (const ext of ['.js', '.ts', '.svelte', '/index.js', '/index.ts']) {
					const candidate = path.join(repoRoot, 'src/lib', `${relPath}${ext}`);
					if (fs.existsSync(candidate)) {
						return { url: pathToFileURL(candidate).href, shortCircuit: true };
					}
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
					return { url: pathToFileURL(candidate).href, shortCircuit: true };
				}
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === 'virtual:vol-ended-app-state') {
			return {
				format: 'module',
				shortCircuit: true,
				source: 'export const page = globalThis.__VOL_ENDED_PAGE__;'
			};
		}
		if (url === 'virtual:vol-ended-app-stores') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const page = { subscribe(fn) { fn(globalThis.__VOL_ENDED_PAGE__); return () => {}; } };'
			};
		}
		if (url === 'virtual:vol-ended-app-forms') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const enhance = () => ({ destroy() {} }); export const applyAction = async () => {};'
			};
		}
		if (url === 'virtual:vol-ended-app-env') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const browser = false; export const dev = false; export const building = false;'
			};
		}
		if (url === 'virtual:vol-ended-app-env-vars') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_MAPTILER_API_KEY = "";'
			};
		}
		if (url === 'virtual:vol-ended-app-navigation') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const goto = async () => {}; export const afterNavigate = () => {}; export const beforeNavigate = () => {}; export const replaceState = () => {}; export const invalidateAll = async () => {};'
			};
		}
		if (url === 'virtual:vol-ended-supabase-server') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const createServiceSupabaseClient = () => null; export const createRequestSupabaseClient = () => null;'
			};
		}
		if (url === 'virtual:vol-ended-supabase-browser') {
			return { format: 'module', shortCircuit: true, source: 'export const supabase = null;' };
		}
		if (url === 'virtual:vol-ended-session') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export async function resolveVerifiedSession() { return { user: null, accessToken: null, verified: false }; }'
			};
		}
		if (url.startsWith('file://') && url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			assert.equal(compiled.warnings.length, 0, `unexpected compiler warnings in ${filename}`);
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { _loadVolunteerEvent } = await import('../../routes/volunteer/[slug]/+page.server.js');
const { load: loadVolunteerGroupsDirectory } =
	await import('../../routes/volunteer/groups/+page.server.js');
const { default: VolunteerEventDetailPage } =
	await import('../../routes/volunteer/[slug]/+page.svelte');
const { default: VolunteerHubPage } = await import('../../routes/volunteer/+page.svelte');
const { default: VolunteerGroupsDirectoryPage } =
	await import('../../routes/volunteer/groups/+page.svelte');

/**
 * @param {string} html
 */
function parseAnchors(html) {
	return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
		href: attrs.match(/\bhref="([^"]+)"/)?.[1] ?? '',
		text: inner
			.replace(/<[^>]+>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim()
	}));
}

test('resolveFlagshipPublicHostGroup resolves only canonical 3-feet-please UUID', () => {
	assert.equal(isThreeFeetPleaseGroupId(MAIN_ORG_GROUP_ID), true);
	assert.equal(isThreeFeetPleaseGroupId(MAIN_ORG_GROUP_ID.toUpperCase()), true);
	assert.equal(isThreeFeetPleaseGroupId('00000000-0000-0000-0000-000000000001'), false);

	const flagship = resolveFlagshipPublicHostGroup(MAIN_ORG_GROUP_ID);
	assert.deepEqual(flagship, {
		id: MAIN_ORG_GROUP_ID,
		slug: MAIN_ORG_GROUP_SLUG,
		name: MAIN_ORG_NAME,
		is_published: false
	});
	assert.equal(isThreeFeetPleaseGroup(flagship), true);
	assert.equal(resolveFlagshipPublicHostGroup('00000000-0000-0000-0000-000000000001'), null);
});

test('_loadVolunteerEvent aliases host_group join, keeps raw host_group_id, resolves flagship 3-feet-please, and never exposes unpublished third-party groups', async () => {
	/** @type {string[]} */
	const requestedUrls = [];

	/**
	 * @param {string} hostGroupId
	 */
	async function loadWithHiddenGroup(hostGroupId) {
		requestedUrls.length = 0;
		/** @param {string} input */
		const mockFetch = async (input) => {
			requestedUrls.push(input);
			if (input.startsWith('/api/v1/volunteer-events?')) {
				return new Response(
					JSON.stringify({
						data: {
							id: 'ev-1',
							slug: 'reggae-rise-up-2026',
							title: 'Reggae Rise Up 2026',
							summary: 'Park and guard festival bikes at Tempe Beach Park.',
							status: 'published',
							event_start: '2026-04-17T18:00:00.000Z',
							event_end: '2026-04-20T05:30:00.000Z',
							timezone: 'America/Phoenix',
							host_group_id: hostGroupId,
							host_group: null
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (input.startsWith('/api/v1/groups?')) {
				return new Response(JSON.stringify({ error: 'Not found' }), {
					status: 404,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		};

		return _loadVolunteerEvent(
			{
				params: { slug: 'reggae-rise-up-2026' },
				fetch: mockFetch,
				cookies: { get: () => null },
				url: new URL('https://3fp.org/volunteer/reggae-rise-up-2026'),
				setHeaders: () => {}
			},
			{ hydrateBundle: false }
		);
	}

	const flagshipResult = await loadWithHiddenGroup(MAIN_ORG_GROUP_ID);
	assert.ok(
		requestedUrls.some(
			(u) =>
				new URL(u, 'https://3fp.org').searchParams.get('select') === '*,host_group:host_group_id(*)'
		),
		'expected aliased host_group:host_group_id(*) select'
	);
	assert.equal(flagshipResult.event.host_group_id, MAIN_ORG_GROUP_ID);
	assert.deepEqual(flagshipResult.hostGroup, {
		id: MAIN_ORG_GROUP_ID,
		slug: MAIN_ORG_GROUP_SLUG,
		name: MAIN_ORG_NAME,
		is_published: false
	});

	const thirdPartyResult = await loadWithHiddenGroup('11111111-1111-4111-8111-111111111111');
	assert.equal(thirdPartyResult.event.host_group_id, '11111111-1111-4111-8111-111111111111');
	assert.equal(thirdPartyResult.hostGroup, null);
});

test('Volunteer event hero prioritizes event.summary over eventType.description and falls back when summary is blank', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer/scottsdale-cycle-the-arts');

	const withSummary = render(VolunteerEventDetailPage, {
		props: {
			data: /** @type {any} */ ({
				event: {
					id: 'ev-cycle-arts',
					slug: 'scottsdale-cycle-the-arts',
					title: 'Scottsdale Cycle the Arts',
					summary: 'Ride a 9.6-mile guided art route through Old Town Scottsdale.',
					status: 'published',
					event_start: '2026-04-12T15:00:00.000Z',
					event_end: '2026-04-12T19:00:00.000Z',
					timezone: 'America/Phoenix'
				},
				eventType: {
					slug: 'ride',
					event_type: 'Community Ride',
					description: 'Generic category text that should not override custom summaries.'
				},
				hostGroup: resolveFlagshipPublicHostGroup(MAIN_ORG_GROUP_ID),
				eventFinished: true,
				opportunities: [],
				customQuestions: [],
				signups: [],
				signupShifts: [],
				signupResponses: [],
				shiftSignupCounts: {},
				user: null
			})
		}
	});

	assert.match(withSummary.body, /Ride a 9\.6-mile guided art route through Old Town Scottsdale\./);
	assert.doesNotMatch(
		withSummary.body,
		/Generic category text that should not override custom summaries\./
	);
	assert.match(withSummary.body, /03 \/ Host[\s\S]*?3 Feet Please/);
	assert.doesNotMatch(withSummary.body, /Independent host/);

	const blankSummary = render(VolunteerEventDetailPage, {
		props: {
			data: /** @type {any} */ ({
				event: {
					id: 'ev-blank-summary',
					slug: 'blank-summary-event',
					title: 'Blank Summary Event',
					summary: '   ',
					status: 'published',
					event_start: '2026-04-12T15:00:00.000Z',
					event_end: '2026-04-12T19:00:00.000Z',
					timezone: 'America/Phoenix'
				},
				eventType: {
					slug: 'ride',
					event_type: 'Community Ride',
					description: 'Fallback category description when summary is blank.'
				},
				eventFinished: false,
				opportunities: [],
				customQuestions: [],
				signups: [],
				signupShifts: [],
				signupResponses: [],
				shiftSignupCounts: {},
				user: null
			})
		}
	});

	assert.match(blankSummary.body, /Fallback category description when summary is blank\./);
});

test('Ended flagship /volunteer/[slug] page routes host links to /3feetplease, renders full Markdown, ruled shift list, MST timezones, capacity copy, and omits ended chrome', () => {
	const longDescription =
		'## Bike Valet Briefing\n\n' +
		'Volunteers staff the secure bike valet corral at Tempe Beach Park across all three days. '.repeat(
			8
		) +
		'\n\n**End of full briefing details.**';

	mockPageState.url = new URL('https://3fp.org/volunteer/reggae-rise-up-2026');
	const rendered = render(VolunteerEventDetailPage, {
		props: {
			data: /** @type {any} */ ({
				event: {
					id: 'ev-reggae',
					slug: 'reggae-rise-up-2026',
					title: 'Reggae Rise Up 2026',
					summary: 'Park and guard festival bikes at Tempe Beach Park.',
					description: longDescription,
					status: 'published',
					event_start: '2026-04-17T18:00:00.000Z',
					event_end: '2026-04-20T05:30:00.000Z',
					timezone: 'America/Phoenix'
				},
				hostGroup: resolveFlagshipPublicHostGroup(MAIN_ORG_GROUP_ID),
				eventFinished: true,
				canManageEvent: true,
				organizerEmail: 'host@3feetplease.org',
				opportunities: [
					{
						id: 'opp-valet',
						event_id: 'ev-reggae',
						title: 'Bike Valet Crew',
						opportunity_type: 'hospitality',
						description: longDescription,
						shifts: [
							{
								id: 'shift-uncapped-empty',
								opportunity_id: 'opp-valet',
								starts_at: '2026-04-17T18:00:00.000Z',
								ends_at: '2026-04-17T22:00:00.000Z',
								timezone: 'America/Phoenix',
								capacity: null
							},
							{
								id: 'shift-uncapped-registered',
								opportunity_id: 'opp-valet',
								starts_at: '2026-04-18T18:00:00.000Z',
								ends_at: '2026-04-18T22:00:00.000Z',
								timezone: 'America/Phoenix',
								capacity: 0
							},
							{
								id: 'shift-capped',
								opportunity_id: 'opp-valet',
								starts_at: '2026-04-19T18:00:00.000Z',
								ends_at: '2026-04-19T22:00:00.000Z',
								timezone: 'America/Phoenix',
								capacity: 6
							}
						]
					}
				],
				customQuestions: [],
				signups: [],
				signupShifts: [],
				signupResponses: [],
				shiftSignupCounts: {
					'shift-uncapped-registered': 2,
					'shift-capped': 4
				},
				user: null
			})
		}
	});

	// Flagship host attribution routes to /3feetplease and never emits /groups/3-feet-please
	assert.doesNotMatch(rendered.body, /\/groups\/3-feet-please/);
	assert.doesNotMatch(rendered.body, /\/volunteer\/groups\/3-feet-please/);
	assert.doesNotMatch(rendered.head, /\/groups\/3-feet-please/);
	assert.match(rendered.head, /https:\/\/3fp\.org\/3feetplease/);
	const anchors = parseAnchors(rendered.body);
	assert.ok(
		anchors.some((a) => a.href === THREE_FEET_PLEASE_PUBLIC_HOST_HREF && a.text === '3 Feet Please')
	);

	// Full Markdown rendered with zero Show full details buttons
	assert.match(rendered.body, /<strong>End of full briefing details\.<\/strong>/);
	assert.doesNotMatch(rendered.body, /Show full details/i);

	// #opportunities renders zero <button> elements, short timezone MST, and proper capacity labels
	const oppSectionMatch = rendered.body.match(
		/<section[^>]*id="opportunities"[^>]*>([\s\S]*?)<\/section>/
	);
	assert.ok(oppSectionMatch, 'expected #opportunities section');
	assert.doesNotMatch(oppSectionMatch[1], /<button\b/i);
	assert.doesNotMatch(oppSectionMatch[1], /America\/Phoenix/);
	assert.doesNotMatch(oppSectionMatch[1], /0 spots/i);
	assert.match(oppSectionMatch[1], /\bMST\b/);
	assert.match(oppSectionMatch[1], /Open capacity/);
	assert.match(oppSectionMatch[1], /2 registered/);
	assert.match(oppSectionMatch[1], /4\/6 spots filled/);

	// Ended chrome hidden while Manage and Edit links remain for authorized managers
	assert.doesNotMatch(rendered.body, /Have a question\?/);
	assert.doesNotMatch(rendered.body, /Organizer contact coming soon/);
	assert.doesNotMatch(rendered.body, /aria-label="Share volunteer event"/);
	assert.ok(anchors.some((a) => a.href === '/volunteer/reggae-rise-up-2026/manage'));
	assert.ok(anchors.some((a) => a.href === '/volunteer/reggae-rise-up-2026/edit'));
});

test('Active upcoming event keeps interactive shift buttons, MST timezone, capacity labels, Share, and magic-link sign-in', () => {
	const futureStart = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 76 * 60 * 60 * 1000).toISOString();
	mockPageState.url = new URL('https://3fp.org/volunteer/upcoming-bike-valet');

	const rendered = render(VolunteerEventDetailPage, {
		props: {
			data: /** @type {any} */ ({
				event: {
					id: 'ev-upcoming',
					slug: 'upcoming-bike-valet',
					title: 'Upcoming Bike Valet',
					summary: 'Help check in bikes downtown.',
					status: 'published',
					event_start: futureStart,
					event_end: futureEnd,
					timezone: 'America/Phoenix'
				},
				hostGroup: {
					id: 'grp-hidden-third-party',
					slug: 'secret-club',
					name: 'Secret Club',
					is_published: false
				},
				eventFinished: false,
				organizerEmail: 'organizer@example.com',
				opportunities: [
					{
						id: 'opp-1',
						event_id: 'ev-upcoming',
						title: 'Check-In Crew',
						opportunity_type: 'check-in',
						shifts: [
							{
								id: 'shift-1',
								opportunity_id: 'opp-1',
								starts_at: futureStart,
								ends_at: futureEnd,
								timezone: 'America/Phoenix',
								capacity: null
							}
						]
					}
				],
				customQuestions: [],
				signups: [],
				signupShifts: [],
				signupResponses: [],
				shiftSignupCounts: {},
				user: null
			})
		}
	});

	// Unpublished third-party group emits no /groups or /volunteer/groups links
	assert.doesNotMatch(rendered.body, /\/groups\/secret-club/);
	assert.doesNotMatch(rendered.body, /\/volunteer\/groups\/secret-club/);
	assert.doesNotMatch(rendered.head, /\/groups\/secret-club/);

	// Active event preserves shift button, MST, Open capacity, sign-in prompt, and question form
	const oppSectionMatch = rendered.body.match(
		/<section[^>]*id="opportunities"[^>]*>([\s\S]*?)<\/section>/
	);
	assert.ok(oppSectionMatch);
	assert.match(oppSectionMatch[1], /<button\b/i);
	assert.doesNotMatch(oppSectionMatch[1], /America\/Phoenix/);
	assert.match(oppSectionMatch[1], /\bMST\b/);
	assert.match(oppSectionMatch[1], /Open capacity/);
	assert.doesNotMatch(oppSectionMatch[1], /0 spots/i);
	assert.match(rendered.body, /Ready to volunteer\?/);
	assert.match(rendered.body, /Have a question\?/);
});

test('Empty /volunteer hub omits filter instructions and renders exactly one /get-involved CTA', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer');
	const rendered = render(VolunteerHubPage, {
		props: {
			data: {
				events: [],
				hostGroups: [],
				eventTypes: [],
				volunteer_opportunities: []
			}
		}
	});

	assert.doesNotMatch(rendered.body, /Filter by host, type, and location/i);
	const getInvolvedAnchors = parseAnchors(rendered.body).filter((a) => a.href === '/get-involved');
	assert.equal(
		getInvolvedAnchors.length,
		1,
		`expected exactly one /get-involved link on empty /volunteer, found ${getInvolvedAnchors.length}`
	);
});

test('Empty /volunteer/groups omits active-groups promise from hero paragraph', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer/groups');
	const rendered = render(VolunteerGroupsDirectoryPage, {
		props: {
			data: /** @type {any} */ ({
				groups: []
			})
		}
	});

	assert.doesNotMatch(rendered.body, /Each group below is hosting volunteer events/i);
	assert.match(rendered.body, /No upcoming volunteer events yet/);
});

test('/volunteer/groups loader aliases host_group join, resolves flagship 3 Feet Please when host_group is null, omits unpublished non-flagship groups, and keeps published groups', async () => {
	const futureStart1 = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
	const futureEnd1 = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
	const futureStart2 = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
	const futureEnd2 = new Date(Date.now() + 50 * 60 * 60 * 1000).toISOString();
	const hiddenThirdPartyId = '11111111-1111-4111-8111-111111111111';
	const publishedGroupId = '22222222-2222-4222-8222-222222222222';

	/** @type {string[]} */
	const requestedUrls = [];

	/** @param {string} input */
	const mockFetch = async (input) => {
		requestedUrls.push(input);
		if (input.startsWith('/api/v1/volunteer-events?')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'ev-flagship',
							slug: 'kids-learn-to-ride',
							title: 'Kids Learn to Ride',
							summary: 'Help kids practice safe riding skills.',
							event_start: futureStart1,
							event_end: futureEnd1,
							timezone: 'America/Phoenix',
							location_name: 'Tempe Beach Park',
							location_address: '80 W Rio Salado Pkwy',
							host_group_id: MAIN_ORG_GROUP_ID,
							host_group: null,
							host_user_id: null
						},
						{
							id: 'ev-hidden-third-party',
							slug: 'secret-club-shift',
							title: 'Secret Club Shift',
							summary: 'Unpublished third-party group shift.',
							event_start: futureStart1,
							event_end: futureEnd1,
							timezone: 'America/Phoenix',
							location_name: 'Private Lot',
							location_address: '123 Hidden St',
							host_group_id: hiddenThirdPartyId,
							host_group: null,
							host_user_id: null
						},
						{
							id: 'ev-published-third-party',
							slug: 'tempe-bike-rodeo',
							title: 'Tempe Bike Rodeo',
							summary: 'Community rodeo hosted by a published group.',
							event_start: futureStart2,
							event_end: futureEnd2,
							timezone: 'America/Phoenix',
							location_name: 'Kiwanis Park',
							location_address: '6111 S All America Way',
							host_group_id: publishedGroupId,
							host_group: {
								id: publishedGroupId,
								slug: 'tempe-bike-action',
								name: 'Tempe Bike Action',
								is_published: true,
								tagline: 'Safer streets in Tempe',
								city: 'Tempe',
								state_region: 'AZ',
								country: 'US',
								logo_url: null,
								cover_photo_url: null
							},
							host_user_id: null
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(JSON.stringify({ data: [] }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};

	const result = await loadVolunteerGroupsDirectory(
		/** @type {any} */ ({
			fetch: mockFetch,
			cookies: { get: () => null }
		})
	);

	const eventsUrl = requestedUrls.find((u) => u.startsWith('/api/v1/volunteer-events?'));
	assert.ok(eventsUrl, 'expected volunteer-events request');
	const selectParam = new URL(eventsUrl, 'https://3fp.org').searchParams.get('select') ?? '';
	assert.match(selectParam, /host_group:host_group_id\(/);

	assert.equal(result.groups.length, 2);
	assert.equal(
		result.groups.some((g) => g.id === hiddenThirdPartyId),
		false
	);

	const flagshipGroup = result.groups.find((g) => g.id === MAIN_ORG_GROUP_ID);
	assert.ok(flagshipGroup, 'expected flagship 3 Feet Please group');
	assert.equal(flagshipGroup.name, MAIN_ORG_NAME);
	assert.equal(flagshipGroup.slug, MAIN_ORG_GROUP_SLUG);
	assert.equal(flagshipGroup.is_published, false);
	assert.deepEqual(
		flagshipGroup.events.map((e) => e.slug),
		['kids-learn-to-ride']
	);

	const publishedGroup = result.groups.find((g) => g.id === publishedGroupId);
	assert.ok(publishedGroup, 'expected published third-party group');
	assert.equal(publishedGroup.slug, 'tempe-bike-action');
	assert.equal(publishedGroup.is_published, true);
});

test('/volunteer hub renders flagship host link to /3feetplease, includes 3 Feet Please in host filter, links published hosts, and renders unpublished third-party hosts as plain text', () => {
	const futureStart = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 76 * 60 * 60 * 1000).toISOString();
	mockPageState.url = new URL('https://3fp.org/volunteer');

	const rendered = render(VolunteerHubPage, {
		props: {
			data: {
				events: [
					{
						id: 'ev-flagship',
						slug: 'kids-learn-to-ride',
						title: 'Kids Learn to Ride',
						summary: 'Help kids learn safe riding.',
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						location_name: 'Tempe Beach Park',
						host_group_id: MAIN_ORG_GROUP_ID
					},
					{
						id: 'ev-published',
						slug: 'tempe-rodeo',
						title: 'Tempe Bike Rodeo',
						summary: 'Local skills clinic.',
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						location_name: 'Kiwanis Park',
						host_group_id: 'grp-published'
					},
					{
						id: 'ev-unpublished',
						slug: 'secret-shift',
						title: 'Secret Shift',
						summary: 'Draft org shift.',
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						location_name: 'Warehouse',
						host_group_id: 'grp-unpublished'
					}
				],
				hostGroups: [
					resolveFlagshipPublicHostGroup(MAIN_ORG_GROUP_ID),
					{
						id: 'grp-published',
						slug: 'tempe-bike-action',
						name: 'Tempe Bike Action',
						is_published: true
					},
					{
						id: 'grp-unpublished',
						slug: 'secret-club',
						name: 'Secret Club',
						is_published: false
					}
				],
				eventTypes: [],
				volunteer_opportunities: []
			}
		}
	});

	const anchors = parseAnchors(rendered.body);
	assert.ok(
		anchors.some((a) => a.href === THREE_FEET_PLEASE_PUBLIC_HOST_HREF && a.text === MAIN_ORG_NAME),
		'expected flagship host link to /3feetplease'
	);
	assert.ok(
		anchors.some(
			(a) => a.href === '/volunteer/groups/tempe-bike-action' && a.text === 'Tempe Bike Action'
		),
		'expected published third-party host link to /volunteer/groups/tempe-bike-action'
	);
	assert.match(
		rendered.body,
		/<option[^>]*value="8c1526c9-8409-4c99-afac-166f25b7f898"[^>]*>3 Feet Please<\/option>/
	);
	assert.match(rendered.body, /<span>Secret Club<\/span>/);
	assert.doesNotMatch(rendered.body, /\/volunteer\/groups\/3-feet-please/);
	assert.doesNotMatch(rendered.body, /\/groups\/3-feet-please/);
	assert.doesNotMatch(rendered.body, /\/volunteer\/groups\/secret-club/);
	assert.doesNotMatch(rendered.body, /\/groups\/secret-club/);
});

test('/volunteer/groups page routes flagship heading/profile to /3feetplease and All events to /volunteer?hostGroupId=..., keeps published links, and suppresses unpublished third-party links', () => {
	const futureStart = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 76 * 60 * 60 * 1000).toISOString();
	mockPageState.url = new URL('https://3fp.org/volunteer/groups');

	const rendered = render(VolunteerGroupsDirectoryPage, {
		props: {
			data: /** @type {any} */ ({
				groups: [
					{
						...resolveFlagshipPublicHostGroup(MAIN_ORG_GROUP_ID),
						total_event_count: 4,
						events: [
							{
								id: 'ev-flagship-1',
								slug: 'kids-learn-to-ride',
								title: 'Kids Learn to Ride',
								event_start: futureStart,
								event_end: futureEnd,
								timezone: 'America/Phoenix',
								can_manage: false
							}
						]
					},
					{
						id: 'grp-published',
						slug: 'tempe-bike-action',
						name: 'Tempe Bike Action',
						is_published: true,
						total_event_count: 4,
						events: [
							{
								id: 'ev-pub-1',
								slug: 'tempe-rodeo',
								title: 'Tempe Bike Rodeo',
								event_start: futureStart,
								event_end: futureEnd,
								timezone: 'America/Phoenix',
								can_manage: false
							}
						]
					},
					{
						id: 'grp-unpublished',
						slug: 'secret-club',
						name: 'Secret Club',
						is_published: false,
						total_event_count: 4,
						events: [
							{
								id: 'ev-unpub-1',
								slug: 'secret-shift',
								title: 'Secret Shift',
								event_start: futureStart,
								event_end: futureEnd,
								timezone: 'America/Phoenix',
								can_manage: false
							}
						]
					}
				]
			})
		}
	});

	const anchors = parseAnchors(rendered.body);
	assert.ok(
		anchors.some((a) => a.href === THREE_FEET_PLEASE_PUBLIC_HOST_HREF && a.text === MAIN_ORG_NAME),
		'expected flagship heading link to /3feetplease'
	);
	assert.ok(
		anchors.some(
			(a) => a.href === THREE_FEET_PLEASE_PUBLIC_HOST_HREF && a.text === 'Group profile'
		),
		'expected flagship Group profile link to /3feetplease'
	);
	assert.ok(
		anchors.some(
			(a) => a.href === `/volunteer?hostGroupId=${MAIN_ORG_GROUP_ID}` && a.text === 'All events'
		),
		'expected flagship All events link to /volunteer?hostGroupId=<MAIN_ORG_GROUP_ID>'
	);

	// Published third-party group preserves /volunteer/groups/[slug] and /groups/[slug]
	assert.ok(
		anchors.some(
			(a) => a.href === '/volunteer/groups/tempe-bike-action' && a.text === 'Tempe Bike Action'
		)
	);
	assert.ok(
		anchors.some((a) => a.href === '/volunteer/groups/tempe-bike-action' && a.text === 'All events')
	);
	assert.ok(
		anchors.some((a) => a.href === '/groups/tempe-bike-action' && a.text === 'Group profile')
	);

	// Zero broken links for flagship or unpublished third-party group
	assert.doesNotMatch(rendered.body, /\/volunteer\/groups\/3-feet-please/);
	assert.doesNotMatch(rendered.body, /\/groups\/3-feet-please/);
	assert.doesNotMatch(rendered.body, /\/volunteer\/groups\/secret-club/);
	assert.doesNotMatch(rendered.body, /\/groups\/secret-club/);
	assert.match(rendered.body, /Secret Club/);
});
