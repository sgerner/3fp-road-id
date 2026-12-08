import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { build as buildVite, createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const RIDE_PAGE_PATH = resolve(ROOT_DIR, 'src/routes/ride/[slug]/+page.svelte');
const RIDE_LAYOUT_PATH = resolve(ROOT_DIR, 'src/routes/ride/+layout.svelte');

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
	viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-detail-test-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/dawn-to-dusk'),
				params: { slug: 'dawn-to-dusk' },
				data: {}
			};
			export const navigating = { to: null, from: null, type: null };
		`,
		'$app/env': `export const browser = false; export const dev = false;`,
		'$app/environment': `export const browser = false; export const dev = false;`,
		'$app/navigation': `
			export const afterNavigate = () => {};
			export const beforeNavigate = () => {};
			export const goto = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
			export const replaceState = () => {};
		`
	};

	vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: {
			noDiscovery: true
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
 *   sourceEventId?: string | null;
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
	sourceEventId = null,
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
				source_event_id: sourceEventId,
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
	assert.match(heroMarkup, /\bpx-7\s+py-4\b/);
	const [, afterHeroEnd] = source.split('<!-- UNCLAIMED CALLOUT -->');
	assert.doesNotMatch(afterHeroEnd || '', /\bpx-7\s+py-4\b/);

	// Shared RSVP participation actions and error alert snippets are defined once and rendered in all three bars
	const [, templateMarkup = ''] = source.split('</script>');
	assert.equal((templateMarkup.match(/\{#snippet rideParticipationActions\(/g) || []).length, 1);
	assert.equal((templateMarkup.match(/\{#snippet rsvpErrorAlert\(/g) || []).length, 1);
	assert.equal((templateMarkup.match(/submitRsvp\(/g) || []).length, 1);
	assert.equal((templateMarkup.match(/Log in to RSVP/g) || []).length, 1);
	assert.equal((templateMarkup.match(/Saving…/g) || []).length, 1);
	assert.equal((templateMarkup.match(/\{#if rsvpError\}/g) || []).length, 1);
	assert.equal((templateMarkup.match(/\{#if selectedCalendarLinks\.googleUrl\}/g) || []).length, 1);
	assert.equal((templateMarkup.match(/\{#if selectedCalendarLinks\.icsUrl\}/g) || []).length, 1);
	assert.match(
		templateMarkup,
		/\{#snippet rsvpErrorAlert\([^)]*\)\}[\s\S]*?<p\s+role="alert"[\s\S]*?\{\/snippet\}/
	);
	assert.equal((templateMarkup.match(/\{@render rideParticipationActions\(/g) || []).length, 3);
	assert.equal((templateMarkup.match(/\{@render rsvpErrorAlert\(/g) || []).length, 3);
	assert.match(heroMarkup, /id="ride-rsvp-actions"[\s\S]*?\{@render rideParticipationActions\(/);
	assert.match(heroMarkup, /\{@render rsvpErrorAlert\([\s\S]*?\bm-0\b/);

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
	assert.match(occurrencesOnlyMarkup, /\{@render rsvpErrorAlert\(/);
	assert.match(occurrencesOnlyMarkup, /\{@render rideParticipationActions\(/);

	// Mobile sticky bar keeps md:hidden, renders shared snippets with compact calendar labels, and AccessibleMapShell preserves props
	assert.match(
		source,
		/data-testid="sticky-ride-rsvp-bar"[\s\S]*?class="[^"]*\bmd:hidden\b[^"]*"[\s\S]*?\{@render rsvpErrorAlert\([\s\S]*?\{@render rideParticipationActions\([\s\S]*?googleLabel:\s*'Google'[\s\S]*?icsLabel:\s*'\.ICS'/
	);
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

	// Unclaimed ride renders zero RSVP buttons while keeping Google + .ics links in hero & desktop bar and unclaimed notice in sidebar
	assert.doesNotMatch(body, />\s*(?:RSVP|Log in to RSVP|Leave ride)\s*</);
	assert.equal(
		findElements(doc, (el) => el.attribs?.['data-testid'] === 'sticky-ride-rsvp-bar').length,
		0
	);
	assert.equal(findElements(doc, (el) => el.attribs?.id === 'participants-heading').length, 0);
	assert.equal(findElements(doc, (el) => el.attribs?.id === 'unclaimed-rsvp-heading').length, 1);
	assert.match(body, /This ride is unclaimed and does not collect RSVPs on 3FP yet\./);

	const barText = getTextContent(desktopBars[0]);
	assert.doesNotMatch(barText, /\bRSVP\b/);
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

	// Hero RSVP button includes disabled opacity and cursor styles alongside Leave ride state
	const heroActions = findElements(doc, (el) => el.attribs?.id === 'ride-rsvp-actions');
	assert.equal(heroActions.length, 1);
	const heroRsvpButton = findElements(
		heroActions[0],
		(el) => el.name === 'button' && /Leave ride/.test(getTextContent(el))
	);
	assert.equal(heroRsvpButton.length, 1);
	const heroRsvpClasses = classTokens(heroRsvpButton[0].attribs?.class);
	assert.equal(heroRsvpClasses.has('disabled:cursor-not-allowed'), true);
	assert.equal(heroRsvpClasses.has('disabled:opacity-60'), true);
	assert.equal(heroRsvpClasses.has('px-7'), true);
	assert.equal(heroRsvpClasses.has('py-4'), true);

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

test('ride layout and detail page render a single breadcrumb bar and a single responsive Manage Ride link', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const layoutSource = readFileSync(RIDE_LAYOUT_PATH, 'utf8');
	const pageSource = readFileSync(RIDE_PAGE_PATH, 'utf8');

	assert.match(layoutSource, /<BreadcrumbNav\b/);
	assert.doesNotMatch(pageSource, /<BreadcrumbNav\b/);
	assert.doesNotMatch(pageSource, />[\s]*Manage ride[\s]*<\/a>/);

	const { createRawSnippet } = await vite.ssrLoadModule('svelte');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const appState = await vite.ssrLoadModule('$app/state');
	const { default: RideLayout } = await vite.ssrLoadModule('/src/routes/ride/+layout.svelte');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const managerData = buildRidePageData({
		hostUserId: 'host-1',
		currentUser: { id: 'host-1', email: 'host@3fp.org' },
		canManage: true
	});
	const prevPageData = appState.page.data;
	appState.page.data = managerData;
	try {
		const pageHtml = render(RidePage, { props: { data: managerData } }).body;
		const children = createRawSnippet(() => ({ render: () => pageHtml }));
		const fullHtml = render(RideLayout, { props: { children } }).body;
		const doc = parseDocument(fullHtml);

		const breadcrumbNavs = findElements(
			doc,
			(el) => el.name === 'nav' && el.attribs?.['aria-label'] === 'Breadcrumb'
		);
		assert.equal(
			breadcrumbNavs.length,
			1,
			'Expected exactly one Breadcrumb nav across layout+page'
		);

		const manageLinks = findElements(
			doc,
			(el) => el.name === 'a' && el.attribs?.href === '/ride/dawn-to-dusk/manage'
		);
		assert.equal(manageLinks.length, 1, 'Expected a single Manage Ride link on detail page');
		const manageClasses = classTokens(manageLinks[0].attribs?.class);
		assert.equal(manageClasses.has('inline-flex'), true);
		assert.equal(manageClasses.has('hidden'), false);
	} finally {
		appState.page.data = prevPageData;
	}
});

test('SSR deduplicates Uncategorized badges, subtitles, addresses, and summary prefixes, guards single-date actions and Participants, and hides >500km finish addresses', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	const singleFutureStart = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString();
	const singleFutureEnd = new Date(
		Date.now() + 6 * 24 * 60 * 60 * 1000 + 2 * 3600 * 1000
	).toISOString();

	// 1. Single-date external ride with Uncategorized chips, doubled organizer/venue, duplicate start address, and exact summary===description
	const singleExternal = buildRidePageData({
		slug: 'hopfly-gravel',
		rideDetails: {
			external_event_url: 'https://www.meetup.com/hopfly-gravel/events/123/',
			external_organizer_name: 'HopFly Brewing'
		},
		occurrences: [
			{
				id: 'occ-single-1',
				status: 'scheduled',
				starts_at: singleFutureStart,
				ends_at: singleFutureEnd,
				timezone: 'America/New_York',
				start_location_name: 'HopFly Brewing',
				start_location_address: 'HopFly Brewing',
				start_latitude: 35.5951,
				start_longitude: -82.5515,
				rsvps: []
			}
		]
	});
	singleExternal.ride.activity.title = 'HopFly Gravel';
	singleExternal.ride.activity.summary = 'Social gravel roll from HopFly Brewing.';
	singleExternal.ride.activity.description = 'Social gravel roll from HopFly Brewing.';
	singleExternal.ride.activity.start_location_name = 'HopFly Brewing';
	singleExternal.ride.activity.start_location_address = 'HopFly Brewing';
	singleExternal.ride.difficultyLevels = [{ name: 'Uncategorized' }, { name: 'Casual' }];
	singleExternal.ride.ridingDisciplines = [{ name: 'Uncategorized' }, { name: 'Gravel' }];

	const singleExternalHtml = render(RidePage, { props: { data: singleExternal } }).body;
	const singleExternalDoc = parseDocument(singleExternalHtml);

	assert.equal(singleExternalHtml.includes('Uncategorized'), false);
	assert.match(singleExternalHtml, />[\s]*Casual[\s]*</);
	assert.match(singleExternalHtml, />[\s]*Gravel[\s]*</);

	// Doubled organizer + venue in subtitle collapses to a single HopFly Brewing segment
	assert.equal(singleExternalHtml.includes('HopFly Brewing · HopFly Brewing'), false);
	// Identical start name and address renders once under Meet
	const [, afterMeet] = singleExternalHtml.split('>Meet<');
	const [meetBlock] = (afterMeet || '').split('>Finish<');
	assert.equal((meetBlock.match(/HopFly Brewing/g) || []).length, 1);

	// Exact repeated summary omits About this ride
	assert.equal(singleExternalHtml.includes('About this ride'), false);

	// Single-date ride renders non-interactive date row (no aria-pressed button) and hides desktop-occurrence-actions
	assert.equal(
		findElements(
			singleExternalDoc,
			(el) => el.name === 'button' && el.attribs?.['aria-pressed'] !== undefined
		).length,
		0
	);
	assert.equal(
		findElements(
			singleExternalDoc,
			(el) => el.attribs?.['data-testid'] === 'desktop-occurrence-actions'
		).length,
		0
	);

	// External ride omits Participants for non-managers
	assert.equal(
		findElements(singleExternalDoc, (el) => el.attribs?.id === 'participants-heading').length,
		0
	);

	// 2. Imported unclaimed ride also omits Participants for non-managers and deduplicates punctuated organizer/location ("Tempe AZ" vs "Tempe, AZ")
	const importedUnclaimed = buildRidePageData({
		slug: 'imported-club-ride',
		rideDetails: { external_organizer_name: 'Tempe AZ' }
	});
	importedUnclaimed.ride.activity.source_event_id = 'weeklyrides:42';
	importedUnclaimed.ride.activity.start_location_name = 'Tempe, AZ';
	importedUnclaimed.ride.occurrences[0].start_location_name = 'Tempe, AZ';
	const importedHtml = render(RidePage, { props: { data: importedUnclaimed } }).body;
	const importedDoc = parseDocument(importedHtml);
	assert.equal(importedHtml.includes('Tempe AZ · Tempe, AZ'), false);
	assert.match(importedHtml, /Tempe, AZ/);
	assert.equal(
		findElements(importedDoc, (el) => el.attribs?.id === 'participants-heading').length,
		0
	);

	// 3. Unhosted community ride (no host, no source_event_id, no external_event_url) renders zero RSVP buttons,
	//    shows unclaimed sidebar notice instead of Participants, strips leading summary prefix from About this ride,
	//    suppresses identical Finish address, and hides >500km Barcelona finish address
	const tipStyleData = buildRidePageData({
		slug: 'tip-ride-2',
		rideDetails: {
			end_location_name: 'Bar/Restaurant',
			end_location_address: 'Bar/Restaurant, Barcelona, España',
			end_latitude: 41.3874,
			end_longitude: 2.1686
		}
	});
	tipStyleData.ride.activity.summary = 'Tuesday night neighborhood social loop.';
	tipStyleData.ride.activity.description =
		'Tuesday night neighborhood social loop.\n\nHelmets and front/rear lights required.';
	tipStyleData.ride.difficultyLevels = [{ name: 'Uncategorized' }];
	tipStyleData.ride.ridingDisciplines = [{ name: 'Uncategorized' }];

	const tipHtml = render(RidePage, { props: { data: tipStyleData } }).body;
	const tipDoc = parseDocument(tipHtml);

	assert.equal(tipHtml.includes('Uncategorized'), false);
	assert.doesNotMatch(tipHtml, />\s*(?:RSVP|Log in to RSVP|Leave ride)\s*</);
	assert.equal(findElements(tipDoc, (el) => el.attribs?.id === 'participants-heading').length, 0);
	assert.equal(findElements(tipDoc, (el) => el.attribs?.id === 'unclaimed-rsvp-heading').length, 1);
	assert.match(tipHtml, /This ride is unclaimed and does not collect RSVPs on 3FP yet\./);

	// Leading summary prefix is removed from About this ride while keeping distinct body copy
	const [, afterAbout] = tipHtml.split('About this ride');
	const [aboutSection] = (afterAbout || '').split('</section>');
	assert.doesNotMatch(aboutSection || '', /Tuesday night neighborhood social loop/);
	assert.match(aboutSection || '', /Helmets and front\/rear lights required\./);

	// Bar/Restaurant name remains while >500km Barcelona address is hidden on page and Google Calendar link
	assert.match(tipHtml, /Bar\/Restaurant/);
	assert.equal(tipHtml.includes('Barcelona'), false);
	const googleLinks = findElements(
		tipDoc,
		(el) => el.name === 'a' && /calendar\.google\.com/.test(el.attribs?.href || '')
	);
	assert.ok(googleLinks.length >= 1);
	const googleDetails = new URL(googleLinks[0].attribs.href).searchParams.get('details') || '';
	assert.match(googleDetails, /Finish: Bar\/Restaurant/);
	assert.equal(googleDetails.includes('Barcelona'), false);
});

test('SSR activates showLocalRsvp, SmsPreferencesSheet, local roster copy, and organizer attribution after claiming an imported ride', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');

	// Before claim: imported ride has source_event_id, no host, and external_event_url
	const unclaimedImportedData = buildRidePageData({
		slug: 'the-friday-ride',
		sourceEventId: 'weeklyrides-the-friday-ride',
		hostUserId: null,
		currentUser: { id: 'organizer-1', email: 'taylor@3fp.org' },
		rideDetails: {
			external_event_url: 'https://www.meetup.com/friday-ride/events/999/',
			external_group_url: null,
			external_organizer_name: 'Friday Night Crew'
		}
	});
	const beforeRender = render(RidePage, { props: { data: unclaimedImportedData } });
	assert.match(beforeRender.body, /href="https:\/\/www\.meetup\.com\/friday-ride\/events\/999\/"/);
	assert.equal(
		beforeRender.body.includes('Checking your optional ride text alert preferences…'),
		false,
		'Unclaimed external ride must not render SmsPreferencesSheet'
	);
	assert.equal(beforeRender.body.includes('No RSVPs yet for the selected occurrence.'), false);

	// After claim: host_user_id is set, external_event_url is cleared, external_group_url & external_organizer_name remain
	const claimedImportedData = buildRidePageData({
		slug: 'the-friday-ride',
		sourceEventId: 'weeklyrides-the-friday-ride',
		hostUserId: 'organizer-1',
		currentUser: { id: 'organizer-1', email: 'taylor@3fp.org' },
		canManage: true,
		rideDetails: {
			external_event_url: null,
			external_group_url: 'https://www.meetup.com/friday-ride/events/999/',
			external_organizer_name: 'Friday Night Crew'
		}
	});
	const afterRender = render(RidePage, { props: { data: claimedImportedData } });
	const afterDoc = parseDocument(afterRender.body);

	// 1. Local RSVP controls render in desktop occurrence actions bar
	const desktopBars = findElements(
		afterDoc,
		(el) => el.attribs?.['data-testid'] === 'desktop-occurrence-actions'
	);
	assert.equal(desktopBars.length, 1);
	assert.match(getTextContent(desktopBars[0]), /RSVP/);

	// 2. Empty roster shows local copy instead of external/unclaimed copy
	assert.match(afterRender.body, /No RSVPs yet for the selected occurrence\./);
	assert.equal(
		afterRender.body.includes('Registration for this ride is hosted externally.'),
		false
	);
	assert.equal(
		afterRender.body.includes('This ride is unclaimed and does not collect RSVPs on 3FP yet.'),
		false
	);

	// 3. External organizer attribution remains intact while external event link CTA is removed
	assert.match(afterRender.body, /External host: Friday Night Crew/);
	assert.doesNotMatch(
		afterRender.body,
		/href="https:\/\/www\.meetup\.com\/friday-ride\/events\/999\/"/
	);

	// 4. Once a rider RSVPs ('going'), SmsPreferencesSheet renders on the claimed local ride
	const claimedWithGoingRsvp = structuredClone(claimedImportedData);
	claimedWithGoingRsvp.ride.occurrences[0].rsvps = [
		{
			id: 'rsvp-1',
			userId: 'organizer-1',
			status: 'going',
			participantName: 'Taylor Organizer',
			participantEmail: 'taylor@3fp.org'
		}
	];
	const rsvpedRender = render(RidePage, { props: { data: claimedWithGoingRsvp } });
	assert.match(rsvpedRender.body, /Checking your optional ride text alert preferences…/);
});

test('SSR renders destination-specific link labels across /ride/[slug] and /ride directory cards without Register copy on non-registration URLs', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RidePage } = await vite.ssrLoadModule('/src/routes/ride/[slug]/+page.svelte');
	const { default: RideDirectoryPage } = await vite.ssrLoadModule('/src/routes/ride/+page.svelte');

	const detailCases = [
		{
			slug: 'phoenix-spokes-meetup',
			groupUrl: 'https://www.meetup.com/phoenix-spokes-people/',
			expectedLabel: 'View Meetup group'
		},
		{
			slug: 'phoenix-velo-strava',
			groupUrl: 'https://www.strava.com/clubs/phoenix-velo?utm_source=ig',
			expectedLabel: 'View Strava club',
			expectedHref: 'https://www.strava.com/clubs/phoenix-velo'
		},
		{
			slug: 'phoenix-downtempo',
			eventUrl:
				'https://www.google.com/url?q=https%3A%2F%2Fwww.instagram.com%2Fphxdowntemporide%2F%3Ffbclid%3DIwAR1&sa=D',
			expectedLabel: 'View on Instagram',
			expectedHref: 'https://www.instagram.com/phxdowntemporide/'
		},
		{
			slug: 'canal-loop-rwgps',
			groupUrl: 'https://ridewithgps.com/routes/41234567?share_sig=abc',
			expectedLabel: 'View route on Ride with GPS',
			expectedHref: 'https://ridewithgps.com/routes/41234567'
		},
		{
			slug: 'city-bike-month',
			groupUrl: 'https://www.phoenix.gov/streets/bicycling',
			expectedLabel: 'View official page'
		}
	];

	for (const item of detailCases) {
		const pageData = buildRidePageData({
			slug: item.slug,
			hostUserId: null,
			hostGroupId: null,
			currentUser: null,
			recurrenceRule: { frequency: 'weekly' },
			rideDetails: {
				external_event_url: item.eventUrl ?? null,
				external_group_url: item.groupUrl ?? null
			}
		});
		const { body } = render(RidePage, { props: { data: pageData } });
		assert.match(body, new RegExp(item.expectedLabel));
		assert.doesNotMatch(body, /Register|External registration/i);
		assert.doesNotMatch(body, />\s*(?:RSVP|Log in to RSVP|Leave ride)\s*</);
		assert.match(body, /This ride is unclaimed and does not collect RSVPs on 3FP yet\./);
		if (item.expectedHref) {
			assert.equal(body.includes(`href="${item.expectedHref}"`), true);
		}
	}

	// Summer Night Ride with rejected v5.airtableusercontent.com link falls back to calendar hero actions + unclaimed notice
	const summerNightData = buildRidePageData({
		slug: 'summer-night-ride',
		hostUserId: null,
		hostGroupId: null,
		currentUser: null,
		rideDetails: {
			external_event_url:
				'https://v5.airtableusercontent.com/v3/u/50/50/1770000000000/abc/summer-night.png',
			external_group_url: null
		}
	});
	const summerNightHtml = render(RidePage, { props: { data: summerNightData } }).body;
	assert.equal(summerNightHtml.includes('airtableusercontent.com'), false);
	assert.doesNotMatch(summerNightHtml, />\s*(?:RSVP|Log in to RSVP|Leave ride)\s*</);
	assert.match(summerNightHtml, /Add to Google Calendar/);
	assert.match(summerNightHtml, /Download \.ics/);
	assert.match(summerNightHtml, /This ride is unclaimed and does not collect RSVPs on 3FP yet\./);

	// /ride directory cards render destination-specific card labels and never show 'External registration' on non-registration links
	const nextStart = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
	const nextEnd = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000 + 3600 * 1000).toISOString();
	const directoryHtml = render(RideDirectoryPage, {
		props: {
			data: {
				rides: [
					{
						id: 'dir-meetup-group',
						slug: 'dir-meetup-group',
						title: 'Meetup Club Ride',
						timezone: 'America/Phoenix',
						hostUserId: null,
						hostGroupId: null,
						startLocationName: 'Tempe Beach Park',
						nextOccurrenceStart: nextStart,
						nextOccurrenceEnd: nextEnd,
						externalGroupUrl: 'https://www.meetup.com/phoenix-spokes-people/',
						rideDetails: { participant_visibility: 'public' }
					},
					{
						id: 'dir-strava-club',
						slug: 'dir-strava-club',
						title: 'Strava Club Ride',
						timezone: 'America/Phoenix',
						hostUserId: 'host-1',
						hostGroupId: null,
						startLocationName: 'Papago Park',
						nextOccurrenceStart: nextStart,
						nextOccurrenceEnd: nextEnd,
						externalEventUrl: 'https://www.strava.com/clubs/phoenix-velo',
						rideDetails: { participant_visibility: 'public' }
					},
					{
						id: 'dir-instagram',
						slug: 'dir-instagram',
						title: 'Phoenix Downtempo',
						timezone: 'America/Phoenix',
						hostUserId: null,
						hostGroupId: null,
						startLocationName: 'Hance Park',
						nextOccurrenceStart: nextStart,
						nextOccurrenceEnd: nextEnd,
						externalEventUrl: 'https://www.instagram.com/phxdowntemporide/',
						rideDetails: { participant_visibility: 'public' }
					},
					{
						id: 'dir-rwgps',
						slug: 'dir-rwgps',
						title: 'Canal Century',
						timezone: 'America/Phoenix',
						hostUserId: 'host-2',
						hostGroupId: null,
						startLocationName: 'Scottsdale Civic Center',
						nextOccurrenceStart: nextStart,
						nextOccurrenceEnd: nextEnd,
						externalEventUrl: 'https://ridewithgps.com/routes/41234567',
						rideDetails: { participant_visibility: 'public' }
					},
					{
						id: 'dir-gov',
						slug: 'dir-gov',
						title: 'City Bike Safety Roll',
						timezone: 'America/Phoenix',
						hostUserId: null,
						hostGroupId: null,
						startLocationName: 'Phoenix City Hall',
						nextOccurrenceStart: nextStart,
						nextOccurrenceEnd: nextEnd,
						externalGroupUrl: 'https://www.phoenix.gov/streets/bicycling',
						rideDetails: { participant_visibility: 'public' }
					}
				],
				calendarEvents: [],
				mapPoints: [],
				featuredRide: null,
				difficultyOptions: [],
				activeHostGroup: null,
				totalRides: 5,
				browsableRides: 5,
				resultsTruncated: false,
				totalRidesIsLowerBound: false,
				safetyCeiling: 2000,
				filters: {
					q: '',
					difficulty: 'all',
					needsHost: false,
					host_group_id: null,
					country: '',
					state_region: '',
					city: '',
					sort: 'date',
					view: 'list',
					page: 1,
					limit: 24,
					month: '2026-12'
				},
				activeMonth: '2026-12',
				defaultMonth: '2026-12',
				proximityActive: false,
				proximityFallback: false,
				proximityLabel: '',
				proximitySource: null
			}
		}
	}).body;

	assert.match(directoryHtml, />Meetup group</);
	assert.match(directoryHtml, />Strava club</);
	assert.match(directoryHtml, />Instagram</);
	assert.match(directoryHtml, />Ride with GPS route</);
	assert.match(directoryHtml, />Official page</);
	assert.doesNotMatch(directoryHtml, /Register|External registration/i);
});

function findCachedChromiumShells() {
	/** @type {string[]} */
	const paths = [];
	const baseDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH || '',
		join(homedir(), '.cache/ms-playwright')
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

async function launchTestChromium() {
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		return await chromium.launch({ headless: true, args });
	} catch {
		const executablePath = [
			...findCachedChromiumShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/chromium'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args });
	}
}

test('client recurring ride expands Show more dates past 5 occurrences, RSVPs to 6th date, and mounts SmsPreferencesSheet only post-RSVP', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-detail-client-'));
	/** @type {Record<string, string>} */
	const clientVirtuals = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/tip-ride-2'),
				params: { slug: 'tip-ride-2' },
				data: {}
			};
		`,
		'$app/env': `export const browser = true; export const dev = false;`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `export const browser = true; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/navigation': `
			export const goto = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
			export const replaceState = (url, state) => {
				window.history.replaceState(state ?? {}, '', url);
			};
		`,
		'virtual:RidePageHost.svelte': `
			<script>
				import RidePage from '/src/routes/ride/[slug]/+page.svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';
				let { data } = $props();
				const assistantContext = setAssistantContext();
				assistantContext.setPathname('/ride/tip-ride-2');
			</script>
			<RidePage {data} />
		`,
		'virtual:ride-detail-entry': `
			import { mount } from 'svelte';
			import Host from 'virtual:RidePageHost.svelte';
			mount(Host, {
				target: document.getElementById('app'),
				props: { data: window.__RIDE_PAGE_DATA }
			});
			window.__RIDE_MOUNTED = true;
		`
	};

	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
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
					name: 'ride-detail-client-virtuals',
					resolveId(id) {
						return id in clientVirtuals ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in clientVirtuals
							? clientVirtuals[id.slice(1)]
							: null;
					}
				},
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-detail-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-detail-client.js',
						assetFileNames: 'ride-detail-client.[ext]'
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
		assert.ok(jsChunk, 'Expected client JS bundle');

		const occurrences = Array.from({ length: 7 }, (_, idx) => {
			const startMs = Date.now() + (idx + 2) * 7 * 24 * 60 * 60 * 1000;
			return {
				id: `occ-${idx + 1}`,
				status: 'scheduled',
				starts_at: new Date(startMs).toISOString(),
				ends_at: new Date(startMs + 2 * 3600 * 1000).toISOString(),
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 33.4323,
				start_longitude: -111.9428,
				rsvps: []
			};
		});

		const pageData = buildRidePageData({
			slug: 'tip-ride-2',
			hostUserId: 'host-1',
			currentUser: { id: 'rider-7', email: 'rider@3fp.org' },
			recurrenceRule: { frequency: 'weekly' },
			occurrences
		});

		/** @type {Array<Record<string, any>>} */
		const rsvpPosts = [];
		let smsPreferencesFetchCount = 0;
		/** @type {null | (() => void)} */
		let releaseNextRsvp = null;
		let holdNextRsvp = false;
		let failNextRsvp = false;
		/** @type {null | (() => void)} */
		let notifyRsvpReceived = null;

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/ride/tip-ride-2') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(
					`<!doctype html><html><body><div id="app"></div><script>window.__RIDE_PAGE_DATA = ${JSON.stringify(pageData)};</script><script type="module" src="/ride-detail-client.js"></script></body></html>`
				);
				return;
			}
			if (url.pathname === '/ride-detail-client.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/api/sms/preferences') {
				smsPreferencesFetchCount += 1;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						preferences: {
							phone: '',
							status: 'paused',
							ride_reminders: false,
							admin_messages: false
						}
					})
				);
				return;
			}
			if (url.pathname === '/api/rides/act-1/rsvp' && req.method === 'POST') {
				let raw = '';
				req.on('data', (chunk) => (raw += chunk));
				req.on('end', () => {
					const parsed = JSON.parse(raw || '{}');
					rsvpPosts.push(parsed);
					const sendResponse = () => {
						if (failNextRsvp) {
							failNextRsvp = false;
							res.writeHead(500, { 'content-type': 'application/json' });
							res.end(JSON.stringify({ error: 'Could not save RSVP.' }));
							return;
						}
						res.writeHead(200, { 'content-type': 'application/json' });
						res.end(
							JSON.stringify({
								data: {
									id: 'rsvp-6',
									user_id: 'rider-7',
									status: parsed.status,
									participant_name: 'Casey Rider'
								}
							})
						);
					};
					if (holdNextRsvp) {
						holdNextRsvp = false;
						releaseNextRsvp = sendResponse;
						notifyRsvpReceived?.();
						notifyRsvpReceived = null;
						return;
					}
					sendResponse();
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise((resolvePromise) => {
			server?.listen(0, '127.0.0.1', () => resolvePromise(undefined));
		});
		const address = server.address();
		const port = typeof address === 'object' && address ? address.port : 0;

		const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		await page.goto(`http://127.0.0.1:${port}/ride/tip-ride-2`, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Reflect.get(window, '__RIDE_MOUNTED') === true);

		// Pre-RSVP: 5 occurrence buttons shown, Show more dates visible, SmsPreferencesSheet NOT mounted
		assert.equal(await page.locator('button[aria-pressed]').count(), 5);
		const showMoreBtn = page.getByRole('button', { name: 'Show more dates' });
		assert.equal(await showMoreBtn.isVisible(), true);
		assert.equal(smsPreferencesFetchCount, 0, 'Must not fetch /api/sms/preferences before RSVP');

		// Expand occurrences past 5 and select 6th occurrence
		await showMoreBtn.click();
		await page.waitForFunction(
			() => document.querySelectorAll('button[aria-pressed]').length === 7
		);
		assert.equal(await page.locator('button[aria-pressed]').count(), 7);
		assert.equal(await showMoreBtn.count(), 0);

		const sixthButton = page.locator('button[aria-pressed]').nth(5);
		await sixthButton.click();
		await page.waitForFunction(
			() =>
				document.querySelectorAll('button[aria-pressed]')[5]?.getAttribute('aria-pressed') ===
				'true'
		);
		assert.equal(await sixthButton.getAttribute('aria-pressed'), 'true');
		assert.equal(smsPreferencesFetchCount, 0);

		// RSVP to 6th occurrence -> shows Saving… in hero & desktop while in-flight, then mounts SmsPreferencesSheet
		holdNextRsvp = true;
		const rsvpInFlight = new Promise((resolvePromise) => {
			notifyRsvpReceived = () => resolvePromise(undefined);
		});
		await page
			.locator('[data-testid="desktop-occurrence-actions"]')
			.getByRole('button', { name: 'RSVP' })
			.click();
		await rsvpInFlight;

		const heroSavingBtn = page.locator('#ride-rsvp-actions').getByRole('button', {
			name: 'Saving…'
		});
		assert.equal(await heroSavingBtn.count(), 1);
		assert.equal(await heroSavingBtn.isDisabled(), true);
		const desktopSavingBtn = page
			.locator('[data-testid="desktop-occurrence-actions"]')
			.getByRole('button', { name: 'Saving…' });
		assert.equal(await desktopSavingBtn.count(), 1);
		assert.equal(await desktopSavingBtn.isDisabled(), true);

		const finishRsvp = /** @type {(() => void) | null} */ (releaseNextRsvp);
		releaseNextRsvp = null;
		finishRsvp?.();
		await page.waitForFunction(
			() => document.body.textContent?.includes('optional ride reminders'),
			null,
			{ timeout: 15_000 }
		);
		assert.equal(rsvpPosts.length, 1);
		assert.deepEqual(rsvpPosts[0], { occurrenceId: 'occ-6', status: 'going' });
		assert.equal(smsPreferencesFetchCount, 1);

		// Failed RSVP surfaces <p role="alert"> in hero and desktop bars
		failNextRsvp = true;
		await page.locator('#ride-rsvp-actions').getByRole('button', { name: 'Leave ride' }).click();
		await page.waitForFunction(
			() =>
				Array.from(document.querySelectorAll('p[role="alert"]')).some((el) =>
					el.textContent?.includes('Could not save RSVP.')
				),
			null,
			{ timeout: 10_000 }
		);
		const heroAlert = page
			.locator('section[aria-labelledby="ride-title"] p[role="alert"]')
			.filter({ hasText: 'Could not save RSVP.' });
		assert.equal(await heroAlert.count(), 1);
		const desktopAlert = page
			.locator('[data-testid="desktop-occurrence-actions"] p[role="alert"]')
			.filter({ hasText: 'Could not save RSVP.' });
		assert.equal(await desktopAlert.count(), 1);

		// Mobile sticky bar renders alert and compact Google / .ICS links with explicit aria-labels when scrolled past hero
		await page.setViewportSize({ width: 390, height: 844 });
		await page.evaluate(() => {
			window.scrollTo(0, document.body.scrollHeight);
			window.dispatchEvent(new Event('scroll'));
		});
		const stickyBar = page.locator('[data-testid="sticky-ride-rsvp-bar"]');
		await stickyBar.waitFor({ state: 'attached', timeout: 10_000 });
		assert.equal(
			await stickyBar
				.locator('p[role="alert"]')
				.filter({ hasText: 'Could not save RSVP.' })
				.count(),
			1
		);
		const stickyGoogleLink = stickyBar.getByRole('link', {
			name: 'Add selected ride date to Google Calendar'
		});
		assert.equal(await stickyGoogleLink.count(), 1);
		assert.equal((await stickyGoogleLink.textContent())?.trim(), 'Google');
		const stickyIcsLink = stickyBar.getByRole('link', {
			name: 'Download .ics calendar file for selected ride date'
		});
		assert.equal(await stickyIcsLink.count(), 1);
		assert.equal((await stickyIcsLink.textContent())?.trim(), '.ICS');
	} finally {
		if (server) await new Promise((resolvePromise) => server?.close(resolvePromise));
		await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});

test('SSR renders stored image_alt_by_url on hero, SeoHead, and gallery, and falls back to title on default image', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RideDetailPage } = await vite.ssrLoadModule(
		'/src/routes/ride/[slug]/+page.svelte'
	);

	const heroUrl = 'https://cdn.example.com/ride-hero.jpg';
	const galleryTwoUrl = 'https://cdn.example.com/ride-gallery-2.jpg';
	const galleryThreeUrl = 'https://cdn.example.com/ride-gallery-3.jpg';

	const withCustomAlts = buildRidePageData({
		slug: 'tempe-sunrise-loop',
		hostUserId: 'host-1',
		rideDetails: {
			image_urls: [heroUrl, galleryTwoUrl, galleryThreeUrl],
			image_alt_by_url: {
				[heroUrl]: 'Cyclists rolling out past Tempe Town Lake at golden hour',
				[galleryTwoUrl]: 'Coffee stop outside Cartel Roasting Co.',
				[galleryThreeUrl]: 'Peloton crossing Mill Avenue Bridge'
			}
		}
	});
	const renderedCustom = render(RideDetailPage, { props: { data: withCustomAlts } });
	assert.match(
		renderedCustom.body,
		/alt="Cyclists rolling out past Tempe Town Lake at golden hour"/
	);
	assert.match(
		renderedCustom.head,
		/property="og:image:alt"\s+content="Cyclists rolling out past Tempe Town Lake at golden hour"/
	);
	assert.match(renderedCustom.body, /alt="Coffee stop outside Cartel Roasting Co\."/);
	assert.match(renderedCustom.body, /alt="Peloton crossing Mill Avenue Bridge"/);

	// Fallback when no custom images exist (DEFAULT_RIDE_IMAGE_URL renders)
	const withDefaultImage = buildRidePageData({
		slug: 'tempe-sunrise-loop',
		hostUserId: 'host-1',
		rideDetails: {
			image_urls: [],
			image_alt_by_url: {}
		}
	});
	const renderedDefault = render(RideDetailPage, { props: { data: withDefaultImage } });
	assert.match(renderedDefault.body, /alt="Dawn to Dusk Social Roll"/);
	assert.match(
		renderedDefault.head,
		/property="og:image:alt"\s+content="Dawn to Dusk Social Roll"/
	);
});

test('ride manage route redirects with auth=required&returnTo and auth=forbidden, and public ride page renders authFlag banner and clean canonical URL', async () => {
	const { readFileSync } = await import('node:fs');
	const { resolveSafeAuthRedirect } = await import('#lib/security/sessionReconciliation.js');
	const { buildCanonicalUrl } = await import('#lib/seo.js');

	const manageServerSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/ride/[slug]/manage/+page.server.js'),
		'utf8'
	);
	assert.match(
		manageServerSource,
		/throw redirect\(\s*303,\s*`\/ride\/\$\{params\.slug\}\?auth=required&returnTo=\$\{encodeURIComponent\(url\.pathname \+ url\.search\)\}`\s*\)/
	);
	assert.match(
		manageServerSource,
		/throw redirect\(303,\s*`\/ride\/\$\{params\.slug\}\?auth=forbidden`\)/
	);

	// Verify the redirect URL works with resolveSafeAuthRedirect and strips auth/returnTo in canonical URL
	const redirectUrl = new URL(
		`/ride/tempe-sunrise-loop?auth=required&returnTo=${encodeURIComponent('/ride/tempe-sunrise-loop/manage?tab=occurrence')}`,
		'https://3fp.org'
	);
	assert.equal(
		resolveSafeAuthRedirect(redirectUrl),
		'/ride/tempe-sunrise-loop/manage?tab=occurrence'
	);
	assert.equal(
		buildCanonicalUrl(redirectUrl, ['auth', 'returnTo']),
		'https://3fp.org/ride/tempe-sunrise-loop'
	);

	const detailPageSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/ride/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(detailPageSource, /buildCanonicalUrl\(page\.url,\s*\['auth',\s*'returnTo'\]\)/);
	assert.match(detailPageSource, /Sign in to manage this ride/);
	assert.match(detailPageSource, /You don't have permission to edit this ride\./);
	assert.match(detailPageSource, /bg-primary-500 text-surface-950/);
	assert.match(detailPageSource, /bg-tertiary-500 text-surface-950/);
});

test('ride calendar links append ?occurrenceId= across mobile rows, desktop chips, and CalendarDayOverflow', () => {
	const rideIndexSource = readFileSync(resolve(ROOT_DIR, 'src/routes/ride/+page.svelte'), 'utf8');
	assert.match(rideIndexSource, /function rideCalendarHref\(ride\)/);
	assert.match(
		rideIndexSource,
		/return occurrenceId \? `\$\{base\}\?occurrenceId=\$\{encodeURIComponent\(occurrenceId\)\}` : base;/
	);
	const hrefMatches = rideIndexSource.match(/(?:href=\{|href:\s*)rideCalendarHref\(ride\)/g) ?? [];
	assert.equal(
		hrefMatches.length,
		3,
		'Expected mobile rows, desktop chips, and CalendarDayOverflow to use rideCalendarHref(ride)'
	);

	// Verify +page.server.js extracts occurrenceId into initialOccurrenceId and isolates sponsorship previews
	const detailServerSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/ride/[slug]/+page.server.js'),
		'utf8'
	);
	assert.match(detailServerSource, /url\?\.searchParams\?\.get\('occurrenceId'\)/);
	assert.match(detailServerSource, /initialOccurrenceId/);
	assert.match(detailServerSource, /includeSeriesSiblings:\s*false/);

	// Verify calendar ICS endpoint uses occurrence activity_event_id and source_slug
	const icsServerSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/api/calendar/rides/[slug]/+server.js'),
		'utf8'
	);
	assert.match(
		icsServerSource,
		/const eventId = occurrence\?\.activity_event_id \|\| ride\.activity\.id;/
	);
	assert.match(
		icsServerSource,
		/const eventSlug = occurrence\?\.source_slug \|\| ride\.activity\.slug;/
	);
	assert.match(
		icsServerSource,
		/uid:\s*`ride-\$\{eventId\}-\$\{occurrence\?\.id \|\| 'default'\}@3fp`/
	);
});

test('SSR pre-selects deep-linked initialOccurrenceId beyond index 5, updates per-date external link and sibling .ics URL, and falls back for unknown occurrenceId', async () => {
	assert.ok(vite, 'Vite server should be initialized');
	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RideDetailPage } = await vite.ssrLoadModule(
		'/src/routes/ride/[slug]/+page.svelte'
	);

	const occurrences = Array.from({ length: 8 }, (_, index) => {
		const start = new Date(Date.now() + (index + 1) * 7 * 86_400_000).toISOString();
		const end = new Date(Date.now() + (index + 1) * 7 * 86_400_000 + 7_200_000).toISOString();
		return {
			id: `occ-series-${index + 1}`,
			activity_event_id: `event-series-${index + 1}`,
			source_slug: `meetup-rmcc-${index + 1}`,
			external_event_url: `https://www.meetup.com/rmcc/events/${1000 + index + 1}/`,
			status: 'scheduled',
			starts_at: start,
			ends_at: end,
			timezone: 'America/Denver',
			start_location_name: 'Golden City Hall',
			start_location_address: '911 10th St, Golden, CO',
			rsvps: []
		};
	});

	const deepLinkedData = {
		...buildRidePageData({
			slug: 'meetup-rmcc-1',
			rideDetails: {
				external_event_url: 'https://www.meetup.com/rmcc/events/1001/',
				external_organizer_name: 'RMCC'
			},
			occurrences
		}),
		initialOccurrenceId: 'occ-series-7'
	};

	const rendered = render(RideDetailPage, { props: { data: deepLinkedData } });
	const doc = parseDocument(rendered.body);

	// Auto-expanded past default batch of 5 so the 7th date is rendered and selected
	const occurrenceButtons = findElements(
		doc,
		(el) => el.name === 'button' && 'aria-pressed' in (el.attribs || {})
	);
	assert.equal(occurrenceButtons.length, 7);
	assert.equal(occurrenceButtons[6].attribs['aria-pressed'], 'true');
	assert.equal(occurrenceButtons[0].attribs['aria-pressed'], 'false');

	// External CTA link reflects the 7th sibling's Meetup URL
	const meetupLinks = findElements(
		doc,
		(el) =>
			el.name === 'a' &&
			(el.attribs?.href || '').includes('https://www.meetup.com/rmcc/events/1007/')
	);
	assert.ok(meetupLinks.length > 0, 'Expected per-date Meetup URL for selected sibling occurrence');

	// .ics link targets the 7th sibling's source_slug and occurrenceId
	const icsLinks = findElements(
		doc,
		(el) =>
			el.name === 'a' &&
			(el.attribs?.href || '').includes(
				'/api/calendar/rides/meetup-rmcc-7?occurrenceId=occ-series-7'
			)
	);
	assert.ok(icsLinks.length > 0, 'Expected sibling .ics URL with source_slug and occurrenceId');

	// Unknown/expired initialOccurrenceId falls back gracefully to the 1st occurrence (batch of 5)
	const fallbackData = {
		...deepLinkedData,
		initialOccurrenceId: 'occ-expired-999'
	};
	const renderedFallback = render(RideDetailPage, { props: { data: fallbackData } });
	const fallbackDoc = parseDocument(renderedFallback.body);
	const fallbackButtons = findElements(
		fallbackDoc,
		(el) => el.name === 'button' && 'aria-pressed' in (el.attribs || {})
	);
	assert.equal(fallbackButtons.length, 5);
	assert.equal(fallbackButtons[0].attribs['aria-pressed'], 'true');
});

test('client ride detail preserves deep-linked occurrenceId, updates URL via replaceState on selection, and routes sibling RSVP to owning activity_event_id', async (t) => {
	const browser = await launchTestChromium();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-detail-series-'));
	/** @type {Record<string, string>} */
	const clientVirtuals = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/series-ride-1?occurrenceId=occ-s-7'),
				params: { slug: 'series-ride-1' },
				data: {},
				state: {}
			};
		`,
		'$app/env': `export const browser = true; export const dev = false;`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `export const browser = true; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/navigation': `
			export const goto = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
			export const replaceState = (url, state) => {
				window.history.replaceState(state ?? {}, '', url);
			};
		`,
		'virtual:RidePageHost.svelte': `
			<script>
				import RidePage from '/src/routes/ride/[slug]/+page.svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';
				let { data } = $props();
				const assistantContext = setAssistantContext();
				assistantContext.setPathname('/ride/series-ride-1');
			</script>
			<RidePage {data} />
		`,
		'virtual:ride-detail-entry': `
			import { mount } from 'svelte';
			import Host from 'virtual:RidePageHost.svelte';
			mount(Host, {
				target: document.getElementById('app'),
				props: { data: window.__RIDE_PAGE_DATA }
			});
			window.__RIDE_MOUNTED = true;
		`
	};

	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: { alias: { '#lib': resolve(ROOT_DIR, 'src/lib') } },
			plugins: [
				{
					name: 'ride-detail-series-virtuals',
					resolveId(id) {
						return id in clientVirtuals ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in clientVirtuals
							? clientVirtuals[id.slice(1)]
							: null;
					}
				},
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-detail-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-detail-series.js',
						assetFileNames: 'ride-detail-series.[ext]'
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
		assert.ok(jsChunk && jsChunk.type === 'chunk', 'Expected bundled client JS chunk');

		const occurrences = Array.from({ length: 8 }, (_, index) => {
			const start = new Date(Date.now() + (index + 1) * 7 * 86_400_000).toISOString();
			const end = new Date(Date.now() + (index + 1) * 7 * 86_400_000 + 7_200_000).toISOString();
			return {
				id: `occ-s-${index + 1}`,
				activity_event_id: `event-s-${index + 1}`,
				source_slug: `series-ride-${index + 1}`,
				status: 'scheduled',
				starts_at: start,
				ends_at: end,
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				rsvps: []
			};
		});

		const pageData = {
			...buildRidePageData({
				slug: 'series-ride-1',
				hostUserId: 'host-1',
				currentUser: { id: 'rider-1', email: 'rider@example.com' },
				occurrences
			}),
			initialOccurrenceId: 'occ-s-7'
		};

		/** @type {Array<{ url: string; body: any }>} */
		const rsvpRequests = [];
		server = createHttpServer((req, res) => {
			if (req.url === '/ride-detail-series.js') {
				res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (req.method === 'POST' && req.url?.startsWith('/api/rides/')) {
				let body = '';
				req.on('data', (chunk) => (body += chunk));
				req.on('end', () => {
					const parsed = JSON.parse(body || '{}');
					rsvpRequests.push({ url: req.url || '', body: parsed });
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(
						JSON.stringify({
							data: {
								id: 'rsvp-sibling-1',
								user_id: 'rider-1',
								status: parsed.status || 'going',
								participant_name: 'Rider'
							}
						})
					);
				});
				return;
			}
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html><html><body><div id="app"></div>
				<script>window.__RIDE_PAGE_DATA = ${JSON.stringify(pageData)};</script>
				<script type="module" src="/ride-detail-series.js"></script>
			</body></html>`);
		});
		await new Promise((resolveListen) =>
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		assert.ok(address && typeof address === 'object');
		const baseUrl = `http://127.0.0.1:${address.port}`;

		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		await page.goto(`${baseUrl}/ride/series-ride-1?occurrenceId=occ-s-7`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => /** @type {any} */ (window).__RIDE_MOUNTED === true);

		// Deep-linked 7th occurrence is auto-expanded and selected
		const buttons = page.locator('button[aria-pressed]');
		assert.equal(await buttons.count(), 7);
		assert.equal(await buttons.nth(6).getAttribute('aria-pressed'), 'true');

		// Clicking the 3rd occurrence updates URL via replaceState
		await buttons.nth(2).click();
		assert.equal(await buttons.nth(2).getAttribute('aria-pressed'), 'true');
		const updatedSearch = await page.evaluate(() => window.location.search);
		assert.equal(updatedSearch, '?occurrenceId=occ-s-3');

		// Submitting RSVP targets the 3rd sibling's owning activity_event_id
		const desktopActions = page.locator('[data-testid="desktop-occurrence-actions"]');
		await desktopActions.getByRole('button', { name: 'RSVP' }).click();
		await page.waitForFunction(() => document.body.innerText.includes("You're in"));
		assert.equal(rsvpRequests.length, 1);
		assert.equal(rsvpRequests[0].url, '/api/rides/event-s-3/rsvp');
		assert.deepEqual(rsvpRequests[0].body, { occurrenceId: 'occ-s-3', status: 'going' });

		await context.close();
	} finally {
		if (server) {
			await new Promise((resolveClose) => server?.close(resolveClose));
		}
		await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});
