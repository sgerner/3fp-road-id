import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { createServer as createViteServer } from 'vite';
import { runAssistantTurn } from './assistantCore.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const RIDE_PAGE_PATH = resolve(ROOT_DIR, 'src/routes/ride/[slug]/+page.svelte');

/**
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [acc]
 */
function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findElements(child, predicate, acc);
		}
	}
	return acc;
}

/**
 * @param {any} node
 * @returns {string}
 */
function getTextContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('');
	}
	return '';
}

/**
 * @param {string | undefined} classAttr
 */
function classTokens(classAttr = '') {
	return new Set(classAttr.trim().split(/\s+/).filter(Boolean));
}

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;

before(async () => {
	const cacheParent = resolve(ROOT_DIR, '.cache');
	mkdirSync(cacheParent, { recursive: true });
	viteCacheDir = mkdtempSync(resolve(cacheParent, 'vite-ride-detail-test-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/dawn-to-dusk'),
				params: { slug: 'dawn-to-dusk' },
				data: {}
			};
		`,
		'$app/env': `export const browser = typeof window !== 'undefined'; export const dev = false;`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `export const browser = typeof window !== 'undefined'; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/navigation': `
			export const goto = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
			export const afterNavigate = () => {};
			export const beforeNavigate = () => {};
		`,
		'virtual:RideDetailAssistantHost.svelte': `
			<script>
				import GlobalAssistant from '/src/lib/components/ai/GlobalAssistant.svelte';
				import RidePage from '/src/routes/ride/[slug]/+page.svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';

				let { data, pathname = '/ride/dawn-to-dusk' } = $props();
				const assistantContext = setAssistantContext();
				assistantContext.setPathname(pathname);
			</script>
			<RidePage {data} />
			<GlobalAssistant {pathname} />
		`,
		'virtual:ride-assistant-entry': `
			import { mount } from 'svelte';
			import Host from 'virtual:RideDetailAssistantHost.svelte';

			try {
				mount(Host, {
					target: document.getElementById('app'),
					props: {
						data: window.__RIDE_FIXTURE_DATA,
						pathname: '/ride/dawn-to-dusk'
					}
				});
				window.__RIDE_HOST_MOUNTED = true;
			} catch (err) {
				window.__RIDE_BOOT_ERROR = String(err?.stack || err);
				window.__RIDE_HOST_MOUNTED = true;
			}
		`
	};

	vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: viteCacheDir,
		publicDir: resolve(ROOT_DIR, 'static'),
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: {
			entries: [
				'src/routes/ride/[slug]/+page.svelte',
				'src/lib/components/ai/GlobalAssistant.svelte'
			]
		},
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'ride-detail-test-virtuals',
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
			svelte({ preprocess: vitePreprocess() })
		],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});
});

after(async () => {
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

/**
 * @param {{
 *   slug?: string;
 *   hostUserId?: string | null;
 *   hostGroupId?: string | null;
 *   group?: { slug: string; name: string } | null;
 *   rideDetails?: Record<string, any>;
 *   occurrences?: Array<Record<string, any>>;
 *   currentUser?: { id: string; email?: string } | null;
 *   canManage?: boolean;
 *   recurrenceRule?: Record<string, any> | null;
 * }} [options]
 */
function buildRidePageData({
	slug = 'dawn-to-dusk',
	hostUserId = null,
	hostGroupId = null,
	group = null,
	rideDetails = {},
	occurrences,
	currentUser = null,
	canManage = false,
	recurrenceRule = null
} = {}) {
	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000).toISOString();
	const secondStart = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
	const secondEnd = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000).toISOString();

	return {
		ride: {
			activity: {
				id: 'act-1',
				slug,
				title: 'Dawn to Dusk Social Roll',
				summary: 'Easy desert cruise at sunrise.',
				description: 'Bring lights and water for https://3fp.org/safety.',
				timezone: 'America/Phoenix',
				starts_at: futureStart,
				ends_at: futureEnd,
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 33.4323,
				start_longitude: -111.9428,
				host_user_id: hostUserId,
				host_group_id: hostGroupId,
				group
			},
			rideDetails: {
				estimated_distance_miles: null,
				estimated_duration_minutes: null,
				elevation_gain_feet: null,
				is_no_drop: true,
				pace_notes: null,
				surface_types: [],
				bike_suitability: [],
				accessibility_notes: null,
				participant_visibility: 'public',
				image_urls: [],
				...rideDetails
			},
			difficultyLevels: [{ name: 'Casual' }],
			ridingDisciplines: [{ name: 'Road' }],
			recurrenceRule,
			occurrences: occurrences ?? [
				{
					id: 'occ-1',
					status: 'scheduled',
					starts_at: futureStart,
					ends_at: futureEnd,
					timezone: 'America/Phoenix',
					start_location_name: 'Tempe Beach Park',
					start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
					start_latitude: 33.4323,
					start_longitude: -111.9428,
					rsvps: []
				},
				{
					id: 'occ-2',
					status: 'scheduled',
					starts_at: secondStart,
					ends_at: secondEnd,
					timezone: 'America/Phoenix',
					start_location_name: 'Papago Park Ramada',
					start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
					start_latitude: 33.4596,
					start_longitude: -111.9487,
					rsvps: []
				}
			]
		},
		currentUser,
		canManage
	};
}

test('ride detail page compiles cleanly for client and server targets', () => {
	const source = readFileSync(RIDE_PAGE_PATH, 'utf8');
	const clientCompiled = compile(source, { filename: RIDE_PAGE_PATH, generate: 'client' });
	const serverCompiled = compile(source, { filename: RIDE_PAGE_PATH, generate: 'server' });

	assert.equal(clientCompiled.warnings.length, 0);
	assert.equal(serverCompiled.warnings.length, 0);
});

test('ride detail template deduplicates stats and claim controls, guards empty rows, and wires desktop occurrence actions', () => {
	const source = readFileSync(RIDE_PAGE_PATH, 'utf8');

	// Hero stats guard Distance, Duration, and Elevation while keeping Drop style
	const [, afterHeroStart] = source.split('<!-- HERO -->');
	const [heroMarkup] = (afterHeroStart || '').split('<!-- UNCLAIMED CALLOUT -->');
	assert.ok(heroMarkup, 'Expected hero section markup');
	assert.match(heroMarkup, /\{#if rideDetails\?\.estimated_distance_miles\}/);
	assert.match(heroMarkup, /\{#if rideDetails\?\.estimated_duration_minutes\}/);
	assert.match(heroMarkup, /\{#if rideDetails\?\.elevation_gain_feet\}/);
	assert.match(heroMarkup, /Drop style/);
	assert.doesNotMatch(heroMarkup, /'TBD'/);
	assert.doesNotMatch(heroMarkup, /onclick=\{claimRide\}/);
	assert.doesNotMatch(heroMarkup, /claimError/);

	// Unclaimed banner holds the single claimRide trigger (sized px-6 py-3.5) and claimError alert
	const [, afterUnclaimedStart] = source.split('<!-- UNCLAIMED CALLOUT -->');
	const [unclaimedMarkup] = (afterUnclaimedStart || '').split('<!-- DETAILS + SIDEBAR -->');
	assert.ok(unclaimedMarkup, 'Expected unclaimed callout markup');
	assert.equal((source.match(/onclick=\{claimRide\}/g) || []).length, 1);
	assert.match(unclaimedMarkup, /onclick=\{claimRide\}/);
	assert.match(unclaimedMarkup, /px-6 py-3\.5[\s\S]*?onclick=\{claimRide\}/);
	assert.doesNotMatch(unclaimedMarkup, /px-7 py-4/);
	assert.match(unclaimedMarkup, /\{#if claimError\}/);

	// Only the hero primary RSVP / Log in to RSVP action branches use px-7 py-4
	const [, afterHeroEnd] = source.split('<!-- UNCLAIMED CALLOUT -->');
	assert.doesNotMatch(afterHeroEnd || '', /\bpx-7\s+py-4\b/);

	// Ride Details removes repeated stats and wraps Pace, Surface, and Bike suitability in {#if} guards
	const [, afterDetailsStart] = source.split('<!-- Ride Details -->');
	const [rideDetailsMarkup] = (afterDetailsStart || '').split('<!-- Hosting -->');
	assert.ok(rideDetailsMarkup, 'Expected Ride Details section markup');
	assert.doesNotMatch(rideDetailsMarkup, /estimated_distance_miles/);
	assert.doesNotMatch(rideDetailsMarkup, /estimated_duration_minutes/);
	assert.doesNotMatch(rideDetailsMarkup, /elevation_gain_feet/);
	assert.doesNotMatch(rideDetailsMarkup, /Drop style/);
	assert.doesNotMatch(rideDetailsMarkup, /Not specified/);
	assert.match(rideDetailsMarkup, /\{#if rideDetails\?\.pace_notes\}/);
	assert.match(rideDetailsMarkup, /\{#if \(rideDetails\?\.surface_types \?\? \[\]\)\.length\}/);
	assert.match(rideDetailsMarkup, /\{#if \(rideDetails\?\.bike_suitability \?\? \[\]\)\.length\}/);

	// Hosting guards on host_group_id || host_user_id and drops redundant Participant list cell
	const [, afterHostingStart] = source.split('<!-- Hosting -->');
	const [hostingMarkup] = (afterHostingStart || '').split('<!-- Upcoming Occurrences -->');
	assert.ok(hostingMarkup, 'Expected Hosting section markup');
	assert.match(
		hostingMarkup,
		/\{#if activity\?\.host_group_id \|\| activity\?\.host_user_id\}[\s\S]*?id="hosting-heading"/
	);
	assert.doesNotMatch(hostingMarkup, /Participant list/);
	assert.doesNotMatch(hostingMarkup, /No host attached yet/);

	// Upcoming Occurrences mounts hidden md:flex desktop action bar outside occurrence <button> rows
	const occurrencesSection = source.slice(source.indexOf('id="occurrences-heading"'));
	const [occurrencesOnlyMarkup] = occurrencesSection.split('<!-- SIDEBAR: MAP + PARTICIPANTS -->');
	assert.ok(occurrencesOnlyMarkup, 'Expected Upcoming Occurrences section markup');
	assert.doesNotMatch(occurrencesSection, /renderLinkifiedText/);
	assert.match(occurrencesOnlyMarkup, /data-testid="desktop-occurrence-actions"/);
	assert.match(occurrencesOnlyMarkup, /\bhidden\b[\s\S]*?\bmd:flex\b/);
	assert.match(occurrencesOnlyMarkup, /submitRsvp\(/);
	assert.match(occurrencesOnlyMarkup, /open-login/);
	assert.match(occurrencesOnlyMarkup, /\{#if rsvpError\}/);
	assert.match(occurrencesOnlyMarkup, /selectedCalendarLinks\.googleUrl/);
	assert.match(occurrencesOnlyMarkup, /selectedCalendarLinks\.icsUrl/);

	// Mobile sticky bar keeps md:hidden and AccessibleMapShell preserves props
	assert.match(source, /data-testid="sticky-ride-rsvp-bar"[\s\S]*?class="[^"]*\bmd:hidden\b[^"]*"/);
	assert.match(
		source,
		/<AccessibleMapShell[\s\S]*?regionLabel=\{`Start location map for \$\{activity\?\.title \|\| 'this ride'\}`\}[\s\S]*?lazy[\s\S]*?lazyRootMargin="200px"[\s\S]*?center=\{\[Number\(mapLatitude\), Number\(mapLongitude\)\]\}[\s\S]*?zoom=\{13\}[\s\S]*?staticMarker=\{\{ lat: mapLatitude, lng: mapLongitude \}\}/
	);
});

test('SSR renders sparse unclaimed ride without duplicate stats, empty spec rows, or Hosting section', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const { body } = render(RidePage, {
		props: {
			data: buildRidePageData({
				currentUser: { id: 'user-99', email: 'rider@3fp.org' },
				recurrenceRule: { frequency: 'weekly' }
			})
		}
	});
	const doc = parseDocument(body);

	// Hero stats omit Distance, Duration, Elevation, and 'TBD', showing Drop style once
	assert.equal(body.includes('TBD'), false);
	assert.equal((body.match(/Drop style/g) || []).length, 1);
	assert.match(body, /No-drop/);
	assert.equal(body.includes('Distance'), false);
	assert.equal(body.includes('Duration'), false);
	assert.equal(body.includes('Elevation'), false);

	// Ride Details keeps Meet and Finish visible while hiding empty Pace, Surface, and Bike suitability
	assert.match(body, />Meet</);
	assert.match(body, />Finish</);
	assert.equal(body.includes('>Pace<'), false);
	assert.equal(body.includes('>Surface<'), false);
	assert.equal(body.includes('>Bike suitability<'), false);

	// Hosting section is omitted when unclaimed; unclaimed banner renders single Claim Ride Series button
	assert.equal(
		findElements(doc, (el) => el.attribs?.id === 'hosting-heading').length,
		0,
		'Unclaimed ride must omit Hosting section'
	);
	assert.equal(
		findElements(doc, (el) => el.attribs?.id === 'unclaimed-heading').length,
		1,
		'Unclaimed ride must render unclaimed banner'
	);
	const claimButtons = findElements(
		doc,
		(el) => el.name === 'button' && /Claim Ride Series/i.test(getTextContent(el))
	);
	assert.equal(claimButtons.length, 1, 'Expected exactly one Claim Ride Series button on page');

	// Desktop occurrence actions bar is rendered outside occurrence buttons with hidden + md:flex
	const desktopBars = findElements(
		doc,
		(el) => el.attribs?.['data-testid'] === 'desktop-occurrence-actions'
	);
	assert.equal(desktopBars.length, 1);
	const barClasses = classTokens(desktopBars[0].attribs?.class);
	assert.equal(barClasses.has('hidden'), true);
	assert.equal(barClasses.has('md:flex'), true);

	// Ensure no nested interactive elements exist inside any <button>
	const buttons = findElements(doc, (el) => el.name === 'button');
	for (const btn of buttons) {
		const nestedControls = findElements(
			btn,
			(child) => child !== btn && (child.name === 'button' || child.name === 'a')
		);
		assert.equal(nestedControls.length, 0, 'Occurrence <button> must not nest buttons or links');
	}

	// Desktop bar includes RSVP button and Google + .ics links for selected occurrence
	const barText = getTextContent(desktopBars[0]);
	assert.match(barText, /RSVP/);
	assert.match(barText, /Add to Google Calendar/);
	assert.match(barText, /Download \.ics/);
});

test('SSR renders populated claimed ride with hero stats, optional spec rows, Hosting organizer, and Leave ride state', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const base = buildRidePageData({
		hostGroupId: 'group-tbag',
		group: { slug: 'tempe-bicycle-action-group', name: 'Tempe Bicycle Action Group' },
		currentUser: { id: 'user-1', email: 'member@3fp.org' },
		rideDetails: {
			estimated_distance_miles: 18,
			estimated_duration_minutes: 75,
			elevation_gain_feet: 420,
			is_no_drop: false,
			pace_notes: '14-16 mph conversational pace',
			surface_types: ['Paved', 'Canal path'],
			bike_suitability: ['Road', 'Gravel']
		}
	});
	base.ride.occurrences[0].rsvps = [
		{ id: 'rsvp-1', userId: 'user-1', status: 'going', participantName: 'Alex Rider' }
	];

	const { body } = render(RidePage, { props: { data: base } });
	const doc = parseDocument(body);

	// Populated stats appear once in hero
	assert.equal((body.match(/Distance/g) || []).length, 1);
	assert.equal((body.match(/Duration/g) || []).length, 1);
	assert.equal((body.match(/Elevation/g) || []).length, 1);
	assert.equal((body.match(/Drop style/g) || []).length, 1);
	assert.match(body, /18 mi/);
	assert.match(body, /75 min/);
	assert.match(body, /420 ft/);
	assert.match(body, /Drop ride/);

	// Optional Ride Details rows render when populated
	assert.match(body, /14-16 mph conversational pace/);
	assert.match(body, /Paved/);
	assert.match(body, /Canal path/);
	assert.match(body, /Gravel/);

	// Hosting renders group organizer link without Participant list cell, and unclaimed banner is hidden
	assert.equal(findElements(doc, (el) => el.attribs?.id === 'unclaimed-heading').length, 0);
	assert.equal(findElements(doc, (el) => el.attribs?.id === 'hosting-heading').length, 1);
	assert.match(body, /href="\/groups\/tempe-bicycle-action-group"/);
	assert.equal(body.includes('Participant list'), false);

	// Desktop occurrence actions reflect active RSVP ('Leave ride' + "You're in")
	const desktopBars = findElements(
		doc,
		(el) => el.attribs?.['data-testid'] === 'desktop-occurrence-actions'
	);
	assert.equal(desktopBars.length, 1);
	const barText = getTextContent(desktopBars[0]);
	assert.match(barText, /You're in/);
	assert.match(barText, /Leave ride/);
});

test('SSR hides both desktop occurrence actions and mobile sticky RSVP bar when zero upcoming occurrences exist', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const { body } = render(RidePage, {
		props: {
			data: buildRidePageData({
				occurrences: []
			})
		}
	});
	const doc = parseDocument(body);

	assert.match(body, /There are no upcoming dates for this ride\./);
	assert.equal(
		findElements(doc, (el) => el.attribs?.['data-testid'] === 'desktop-occurrence-actions').length,
		0
	);
	assert.equal(
		findElements(doc, (el) => el.attribs?.['data-testid'] === 'sticky-ride-rsvp-bar').length,
		0
	);
});

test('SSR renders occurrence title_override, start and finish overrides, calendar override links, and square badges', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const futureStart = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000).toISOString();

	const data = buildRidePageData({
		hostUserId: 'host-1',
		rideDetails: {
			end_location_name: 'Tempe Beach Park',
			end_location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
		},
		occurrences: [
			{
				id: 'occ-override-1',
				status: 'scheduled',
				starts_at: futureStart,
				ends_at: futureEnd,
				timezone: 'America/Phoenix',
				title_override: 'Full Moon Canal Special',
				start_location_name: 'Papago Park Ramada',
				start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
				start_latitude: 33.4596,
				start_longitude: -111.9487,
				end_location_name: 'Pedal Haus Brewery',
				end_location_address: '730 S Mill Ave, Tempe, AZ',
				rsvps: []
			}
		]
	});

	const { body } = render(RidePage, { props: { data } });
	const doc = parseDocument(body);

	// Hero title shows title_override and series reference
	const titleNodes = findElements(doc, (el) => el.attribs?.id === 'ride-title');
	assert.equal(titleNodes.length, 1);
	assert.equal(getTextContent(titleNodes[0]).trim(), 'Full Moon Canal Special');
	assert.match(body, /Series: Dawn to Dusk Social Roll/);

	// Meet and Finish show occurrence overrides and Date override square badges
	assert.match(body, /Papago Park Ramada/);
	assert.match(body, /625 N Galvin Pkwy, Phoenix, AZ/);
	assert.match(body, /Pedal Haus Brewery/);
	assert.match(body, /730 S Mill Ave, Tempe, AZ/);
	assert.equal((body.match(/Date override/g) || []).length, 2);

	// Upcoming occurrence button shows plain-text start -> finish and Override badge without nested links/buttons
	assert.match(body, /Papago Park Ramada → Pedal Haus Brewery/);
	const buttons = findElements(doc, (el) => el.name === 'button');
	for (const btn of buttons) {
		const nested = findElements(
			btn,
			(child) => child !== btn && (child.name === 'button' || child.name === 'a')
		);
		assert.equal(nested.length, 0);
	}

	// Google Calendar link carries overridden title, start location, and Finish description
	const googleLinks = findElements(
		doc,
		(el) => el.name === 'a' && /calendar\.google\.com/.test(el.attribs?.href || '')
	);
	assert.ok(googleLinks.length >= 1, 'Expected Google Calendar link');
	const googleUrl = new URL(googleLinks[0].attribs.href);
	assert.equal(googleUrl.searchParams.get('text'), 'Full Moon Canal Special');
	assert.match(googleUrl.searchParams.get('location') || '', /Papago Park Ramada/);
	assert.match(googleUrl.searchParams.get('details') || '', /Finish: Pedal Haus Brewery/);

	// .ics link targets selected occurrenceId
	const icsLinks = findElements(
		doc,
		(el) => el.name === 'a' && /\/api\/calendar\/rides\//.test(el.attribs?.href || '')
	);
	assert.ok(icsLinks.length >= 1, 'Expected .ics download link');
	assert.match(icsLinks[0].attribs.href, /occurrenceId=occ-override-1/);
});

test('SSR treats map coordinates as a pair and falls back to both series coordinates on one-sided occurrence overrides', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const futureStart = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000).toISOString();

	// 1. Latitude-only occurrence override falls back to both series coordinates (33.4323, -111.9428)
	const latOnlyData = buildRidePageData({
		occurrences: [
			{
				id: 'occ-lat-only',
				status: 'scheduled',
				starts_at: futureStart,
				ends_at: futureEnd,
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 34.0522,
				start_longitude: null,
				rsvps: []
			}
		]
	});
	const latOnlyDoc = parseDocument(render(RidePage, { props: { data: latOnlyData } }).body);
	const latOnlyMaps = findElements(latOnlyDoc, (el) =>
		classTokens(el.attribs?.class).has('accessible-map-shell')
	);
	assert.equal(latOnlyMaps.length, 1);
	assert.equal(latOnlyMaps[0].attribs['data-lat'], '33.4323');
	assert.equal(latOnlyMaps[0].attribs['data-lng'], '-111.9428');

	// 2. Longitude-only occurrence override falls back to both series coordinates (33.4323, -111.9428)
	const lngOnlyData = buildRidePageData({
		occurrences: [
			{
				id: 'occ-lng-only',
				status: 'scheduled',
				starts_at: futureStart,
				ends_at: futureEnd,
				timezone: 'America/Phoenix',
				start_location_name: null,
				start_location_address: null,
				start_latitude: null,
				start_longitude: -118.2437,
				rsvps: []
			}
		]
	});
	const lngOnlyDoc = parseDocument(render(RidePage, { props: { data: lngOnlyData } }).body);
	const lngOnlyMaps = findElements(lngOnlyDoc, (el) =>
		classTokens(el.attribs?.class).has('accessible-map-shell')
	);
	assert.equal(lngOnlyMaps.length, 1);
	assert.equal(lngOnlyMaps[0].attribs['data-lat'], '33.4323');
	assert.equal(lngOnlyMaps[0].attribs['data-lng'], '-111.9428');

	// 3. Complete valid occurrence coordinate pair uses both occurrence coordinates
	const validPairData = buildRidePageData({
		occurrences: [
			{
				id: 'occ-both-valid',
				status: 'scheduled',
				starts_at: futureStart,
				ends_at: futureEnd,
				timezone: 'America/Phoenix',
				start_location_name: 'Papago Park Ramada',
				start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
				start_latitude: 33.4596,
				start_longitude: -111.9487,
				rsvps: []
			}
		]
	});
	const validPairDoc = parseDocument(render(RidePage, { props: { data: validPairData } }).body);
	const validPairMaps = findElements(validPairDoc, (el) =>
		classTokens(el.attribs?.class).has('accessible-map-shell')
	);
	assert.equal(validPairMaps.length, 1);
	assert.equal(validPairMaps[0].attribs['data-lat'], '33.4596');
	assert.equal(validPairMaps[0].attribs['data-lng'], '-111.9487');

	// 4. Venue override with one-sided coordinates hides map rather than plotting hybrid or wrong series pin
	const overriddenVenueOneSidedData = buildRidePageData({
		occurrences: [
			{
				id: 'occ-override-one-sided',
				status: 'scheduled',
				starts_at: futureStart,
				ends_at: futureEnd,
				timezone: 'America/Phoenix',
				start_location_name: 'Papago Park Ramada',
				start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
				start_latitude: 33.4596,
				start_longitude: null,
				rsvps: []
			}
		]
	});
	const overriddenDoc = parseDocument(
		render(RidePage, { props: { data: overriddenVenueOneSidedData } }).body
	);
	const overriddenMaps = findElements(overriddenDoc, (el) =>
		classTokens(el.attribs?.class).has('accessible-map-shell')
	);
	assert.equal(overriddenMaps.length, 0);
});

async function launchChromiumForRideTest() {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const executablePath = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

test('selecting a later occurrence on /ride/[slug] forwards selectedOccurrenceId from GlobalAssistant and grounds the assistant reply in that occurrence', async (t) => {
	const viteServer = vite;
	assert.ok(viteServer, 'Vite server must be initialized');
	let browser = await launchChromiumForRideTest();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const firstStart = '2027-01-09T01:30:00.000Z';
	const firstEnd = '2027-01-09T03:00:00.000Z';
	const laterStart = '2027-01-16T01:30:00.000Z';
	const laterEnd = '2027-01-16T03:00:00.000Z';

	const pageData = buildRidePageData({
		slug: 'dawn-to-dusk',
		occurrences: [
			{
				id: 'occ-1',
				status: 'scheduled',
				starts_at: firstStart,
				ends_at: firstEnd,
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 33.4323,
				start_longitude: -111.9428,
				rsvps: []
			},
			{
				id: 'occ-2',
				status: 'scheduled',
				starts_at: laterStart,
				ends_at: laterEnd,
				timezone: 'America/Phoenix',
				title_override: 'Holiday Lights Canal Cruise',
				start_location_name: 'Papago Park Ramada',
				start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
				start_latitude: 33.4596,
				start_longitude: -111.9487,
				rsvps: []
			}
		]
	});

	/** @type {Array<Record<string, any>>} */
	const assistantRequests = [];
	const rideDbFixture = {
		from(table) {
			const rows =
				table === 'activity_events'
					? [
							{
								...pageData.ride.activity,
								activity_type: 'ride',
								status: 'published',
								upcoming_occurrences: pageData.ride.occurrences
							}
						]
					: table === 'ride_details'
						? [{ activity_event_id: 'act-1', is_no_drop: true }]
						: [];
			const builder = {
				select() {
					return builder;
				},
				eq() {
					return builder;
				},
				maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
				then: (onFulfilled, onRejected) =>
					Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected)
			};
			return builder;
		}
	};

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (req.method === 'POST' && url.pathname === '/api/ai/assistant') {
				let raw = '';
				for await (const chunk of req) raw += chunk;
				const parsed = JSON.parse(raw || '{}');
				assistantRequests.push(parsed);
				const turn = await runAssistantTurn({
					supabase: rideDbFixture,
					pathname: parsed.pathname || null,
					selectedOccurrenceId: parsed.selectedOccurrenceId || null,
					messages: parsed.messages || [],
					aiModelOverride: null,
					now: new Date('2027-01-01T00:00:00.000Z')
				});
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						mode: 'discover',
						reply: turn.reply,
						followUpQuestion: turn.followUpQuestion || null,
						recommendations: turn.recommendations,
						navigationTarget: turn.navigationTarget,
						context: turn.context
					})
				);
				return;
			}
			if (url.pathname === '/ride/dawn-to-dusk') {
				const serialized = JSON.stringify(pageData).replace(/</g, '\\u003c');
				const html = await viteServer.transformIndexHtml(
					'/ride/dawn-to-dusk',
					`<!doctype html><html lang="en"><head><meta charset="utf-8" /><link rel="icon" href="data:," /></head><body><div id="app"></div><script>window.__RIDE_FIXTURE_DATA = ${serialized};</script><script type="module" src="/@id/__x00__virtual:ride-assistant-entry"></script></body></html>`
				);
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}
			viteServer.middlewares(req, res);
		} catch (err) {
			res.writeHead(500);
			res.end(String(err));
		}
	});

	await new Promise((/** @type {(value?: void) => void} */ resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen())
	);
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());

	/** @type {import('playwright').BrowserContext | null} */
	let context = null;
	try {
		context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		/** @type {import('playwright').Page | null} */
		let page = null;
		/** @type {unknown} */
		let lastGotoError = null;
		for (let attempt = 0; attempt < 3; attempt += 1) {
			/** @type {import('playwright').Page | null} */
			let candidate = null;
			try {
				if (!context) {
					context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
				}
				candidate = await context.newPage();
				candidate.setDefaultTimeout(20000);
				let sawOutdatedOptimizeDep = false;
				/** @type {(err: Error) => void} */
				let rejectOutdatedOptimizeDep = () => {};
				const outdatedOptimizeDepPromise = new Promise((_, reject) => {
					rejectOutdatedOptimizeDep = reject;
				});
				outdatedOptimizeDepPromise.catch(() => {});
				candidate.on('response', (res) => {
					if (res.status() === 504) {
						sawOutdatedOptimizeDep = true;
						rejectOutdatedOptimizeDep(new Error(`Outdated Optimize Dep (504) for ${res.url()}`));
					}
				});
				await candidate.goto(`http://127.0.0.1:${address.port}/ride/dawn-to-dusk`, {
					waitUntil: 'domcontentloaded'
				});
				if (sawOutdatedOptimizeDep) {
					await viteServer.waitForRequestsIdle?.().catch?.(() => {});
					await candidate.close().catch(() => {});
					continue;
				}
				await Promise.race([
					candidate.waitForFunction(
						() => Boolean(/** @type {any} */ (window).__RIDE_HOST_MOUNTED),
						undefined,
						{ timeout: 20000 }
					),
					outdatedOptimizeDepPromise
				]);
				page = candidate;
				break;
			} catch (err) {
				lastGotoError = err;
				const msg = String(/** @type {any} */ (err)?.message || err);
				await viteServer.waitForRequestsIdle?.().catch?.(() => {});
				if (candidate) await candidate.close().catch(() => {});
				if (
					attempt < 2 &&
					(msg.includes('Page crashed') ||
						msg.includes('Target closed') ||
						msg.includes('Browser has been closed'))
				) {
					if (context) await context.close().catch(() => {});
					context = null;
					await browser.close().catch(() => {});
					const relaunched = await launchChromiumForRideTest();
					if (relaunched) browser = relaunched;
				}
			}
		}
		if (!page) {
			throw lastGotoError || new Error('Failed to mount ride detail fixture page');
		}
		const bootError = await page.evaluate(() => /** @type {any} */ (window).__RIDE_BOOT_ERROR);
		assert.equal(bootError, undefined, `Unexpected client mount error: ${bootError}`);

		// Click the second upcoming occurrence button ("Papago Park Ramada")
		const laterButton = page
			.locator('section[aria-labelledby="occurrences-heading"] button[aria-pressed]')
			.nth(1);
		await laterButton.click();
		await page.waitForFunction(() => {
			const buttons = document.querySelectorAll(
				'section[aria-labelledby="occurrences-heading"] button[aria-pressed]'
			);
			return buttons[1]?.getAttribute('aria-pressed') === 'true';
		});

		// Open GlobalAssistant and ask about the ride's date and meetup
		await page.locator('.assistant-lane-root button').click();
		const dialog = page.getByRole('dialog', { name: '3FP assistant' });
		await dialog.locator('textarea').fill('When and where does this ride meet?');
		await dialog.getByRole('button', { name: /send message/i }).click();

		await page.waitForFunction(
			() => document.body.innerText.includes('Selected ride starts Jan 15, 2027'),
			undefined,
			{ timeout: 10000 }
		);

		assert.equal(assistantRequests.length, 1);
		assert.equal(assistantRequests[0].pathname, '/ride/dawn-to-dusk');
		assert.equal(assistantRequests[0].selectedOccurrenceId, 'occ-2');

		const dialogText = await dialog.innerText();
		assert.match(dialogText, /Selected ride starts Jan 15, 2027/);
		assert.match(dialogText, /Papago Park Ramada, 625 N Galvin Pkwy, Phoenix, AZ/);
		assert.doesNotMatch(dialogText, /Tempe Beach Park/);
	} finally {
		if (context) await context.close().catch(() => {});
		await browser.close().catch(() => {});
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(resolveClose));
	}
});
