import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomUtils, parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {{ url: URL, data: Record<string, any>, state: Record<string, any> }} */
const mockPageState = {
	url: new URL('https://3fp.org/volunteer'),
	data: {},
	state: {}
};

globalThis.__VOLUNTEER_CHROME_MOCK_PAGE__ = mockPageState;

const VIRTUAL_MODULES = new Map([
	['$app/state', 'export const page = globalThis.__VOLUNTEER_CHROME_MOCK_PAGE__;'],
	['$app/env', 'export const browser = false; export const dev = false;'],
	['$app/environment', 'export const browser = false; export const dev = false;'],
	[
		'$app/env/public',
		"export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co'; export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder'; export const PUBLIC_URL_BASE = 'https://3fp.org';"
	],
	[
		'$env/static/public',
		"export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co'; export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder'; export const PUBLIC_URL_BASE = 'https://3fp.org'; export const PUBLIC_TURNSTILE_SITE_KEY = ''; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';"
	],
	[
		'$app/navigation',
		'export const afterNavigate = () => {}; export const beforeNavigate = () => {}; export const replaceState = () => {}; export const goto = async () => {}; export const invalidateAll = async () => {};'
	],
	['$app/forms', 'export const enhance = () => ({ destroy() {} });'],
	['$env/dynamic/public', 'export const env = {};']
]);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (VIRTUAL_MODULES.has(specifier)) {
			return {
				url: `virtual:volunteer-chrome:${specifier}`,
				shortCircuit: true
			};
		}
		if (specifier === '../../toaster-svelte') {
			return {
				url: 'virtual:volunteer-chrome:toaster',
				shortCircuit: true
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const relPath = specifier.slice('#lib/'.length);
			for (const ext of ['.js', '.ts', '.svelte']) {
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
			for (const ext of ['.js', '.ts', '.svelte']) {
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
		if (url.startsWith('virtual:volunteer-chrome:')) {
			const key = url.slice('virtual:volunteer-chrome:'.length);
			if (key === 'toaster') {
				return {
					format: 'module',
					shortCircuit: true,
					source: 'export const toaster = { success() {}, error() {}, info() {} };'
				};
			}
			return {
				format: 'module',
				shortCircuit: true,
				source: VIRTUAL_MODULES.get(key) ?? 'export {};'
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

const { default: VolunteerHubPage } = await import('../../routes/volunteer/+page.svelte');
const { default: VolunteerGroupPage } =
	await import('../../routes/volunteer/groups/[slug]/+page.svelte');
const { default: VolunteerGroupsDirectoryPage } =
	await import('../../routes/volunteer/groups/+page.svelte');
const { default: VolunteerShiftsPage } = await import('../../routes/volunteer/shifts/+page.svelte');
const { default: VolunteerHostedPage } = await import('../../routes/volunteer/hosted/+page.svelte');
const { default: VolunteerEventsExplorer } =
	await import('#lib/components/volunteer/VolunteerEventsExplorer.svelte');
const { default: VolunteerNewPage } = await import('../../routes/volunteer/new/+page.svelte');
const { default: VolunteerEventDetailPage } =
	await import('../../routes/volunteer/[slug]/+page.svelte');
const { default: CommunicationsStep } =
	await import('#lib/components/volunteer/CommunicationsStep.svelte');

/**
 * @param {any} component
 * @param {Record<string, any>} props
 */
function renderComponent(component, props) {
	return render(component, { props });
}

function findTags(doc, predicate) {
	return DomUtils.findAll((node) => node.type === 'tag' && predicate(node), doc.children);
}

function getText(node) {
	return DomUtils.textContent(node).replace(/\s+/g, ' ').trim();
}

const FUTURE_START = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const FUTURE_END = new Date(
	Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
).toISOString();
const PAST_START = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
const PAST_END = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000).toISOString();

test('single-group volunteer page renders one h1 hero, omits duplicate Group Profile CTA, host select, and self-links', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer/groups/tempe-bicycle-action-group');

	const group = {
		id: 'grp-1',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Better biking in Tempe',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		website_url: 'https://biketempe.org'
	};

	const { body } = renderComponent(VolunteerGroupPage, {
		data: {
			group,
			events: [
				{
					id: 'ev-1',
					slug: 'tempe-bike-valet',
					title: 'Tempe Bike Valet',
					summary: 'Park bikes safely downtown.',
					event_start: FUTURE_START,
					event_end: FUTURE_END,
					timezone: 'America/Phoenix',
					location_name: 'Tempe Beach Park',
					host_group_id: 'grp-1',
					event_type_slug: 'outreach',
					status: 'published'
				}
			],
			hostGroups: [group],
			eventTypes: [{ slug: 'outreach', event_type: 'Outreach' }],
			volunteer_opportunities: [{ id: 'opp-1', event_id: 'ev-1' }]
		}
	});

	const doc = parseDocument(body);
	const h1s = findTags(doc, (el) => el.name === 'h1');
	assert.equal(h1s.length, 1, 'Expected exactly one h1 hero on /volunteer/groups/[slug]');
	assert.equal(getText(h1s[0]), 'Tempe Bicycle Action Group');

	const selects = findTags(doc, (el) => el.name === 'select');
	assert.equal(
		selects.some((s) => s.attribs['aria-label'] === 'Filter by host group'),
		false,
		'Expected host group filter select to be omitted on single-group page'
	);
	assert.equal(
		selects.some((s) => s.attribs['aria-label'] === 'Filter by event type'),
		true,
		'Expected event type filter select to remain available when events exist'
	);

	const anchors = findTags(doc, (el) => el.name === 'a');
	assert.equal(
		anchors.some((a) => a.attribs.href === '/volunteer/groups/tempe-bicycle-action-group'),
		false,
		'Expected zero self-links to /volunteer/groups/tempe-bicycle-action-group'
	);
	assert.equal(
		anchors.some((a) => getText(a) === 'Group Profile'),
		false,
		'Expected GroupHeroCard duplicate Group Profile link to be suppressed via profileHref=""'
	);
	assert.doesNotMatch(body, /Host groups/i);
});

test('unfiltered empty /volunteer hides filters, zero-stat strip, view toggles, duplicate footer banner, and filter-blaming copy while keeping one Create an event button and one /get-involved CTA', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer');

	const { body } = renderComponent(VolunteerHubPage, {
		data: {
			events: [],
			hostGroups: [],
			eventTypes: [{ slug: 'ride', event_type: 'Ride Support' }],
			volunteer_opportunities: []
		}
	});

	const doc = parseDocument(body);
	const filterSection = findTags(
		doc,
		(el) => el.name === 'section' && el.attribs['aria-label'] === 'Filter volunteer opportunities'
	);
	assert.equal(
		filterSection.length,
		0,
		'Expected filter toolbar to be hidden when unfiltered empty'
	);

	const viewButtons = findTags(
		doc,
		(el) => el.name === 'button' && ['list', 'calendar', 'map'].includes(getText(el).toLowerCase())
	);
	assert.equal(
		viewButtons.length,
		0,
		'Expected view toggle buttons to be hidden when unfiltered empty'
	);

	assert.doesNotMatch(body, /01 \/ Metric/);
	assert.doesNotMatch(body, /clear some filters/i);
	assert.doesNotMatch(body, /Filter by host, type, and location/i);

	const createLinks = findTags(
		doc,
		(el) => el.name === 'a' && el.attribs.href === '/volunteer/new'
	);
	assert.equal(
		createLinks.length,
		1,
		'Expected exactly one Create an event CTA on empty /volunteer'
	);
	assert.match(getText(createLinks[0]), /Create an event/i);

	const getInvolvedLinks = findTags(
		doc,
		(el) => el.name === 'a' && el.attribs.href === '/get-involved'
	);
	assert.equal(
		getInvolvedLinks.length,
		1,
		'Expected exactly one /get-involved CTA on empty /volunteer'
	);
	assert.ok(getInvolvedLinks.some((el) => /Explore open roles/i.test(getText(el))));
	assert.equal(
		getInvolvedLinks.some((el) => /Visit Get Involved/i.test(getText(el))),
		false,
		'Expected duplicate footer /get-involved banner to be hidden when empty'
	);

	const liveRegions = findTags(doc, (el) => el.attribs.role === 'status');
	assert.equal(liveRegions.length, 1, 'Expected LiveStatusRegion to stay mounted');
});

test('VolunteerEventsExplorer calendar view omits per-cell No events text', () => {
	mockPageState.url = new URL('https://3fp.org/volunteer?view=calendar');

	const { body } = renderComponent(VolunteerEventsExplorer, {
		eventsData: [
			{
				id: 'ev-cal-1',
				slug: 'mesa-light-giveaway',
				title: 'Mesa Light Giveaway',
				event_start: FUTURE_START,
				event_end: FUTURE_END,
				timezone: 'America/Phoenix',
				status: 'published'
			}
		],
		hostGroupsData: [],
		eventTypesData: [],
		opportunitiesData: []
	});

	assert.doesNotMatch(body, />No events</);
});

test('/volunteer/groups loader returns total_event_count and +page.svelte sums full counts, drops search h2, gates All events > 3, and links empty view to /get-involved', async () => {
	const groupsServerSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/groups/+page.server.js'),
		'utf8'
	);
	assert.match(groupsServerSource, /total_event_count:\s*sortedEvents\.length/);

	mockPageState.url = new URL('https://3fp.org/volunteer/groups');

	const makePreviewEvents = (count) =>
		Array.from({ length: count }, (_, idx) => ({
			id: `ev-${idx + 1}`,
			slug: `event-${idx + 1}`,
			title: `Community Shift ${idx + 1}`,
			event_start: FUTURE_START,
			event_end: FUTURE_END,
			timezone: 'America/Phoenix',
			can_manage: false
		}));

	const { body: populatedBody } = renderComponent(VolunteerGroupsDirectoryPage, {
		data: {
			groups: [
				{
					id: 'g-small',
					slug: 'small-club',
					name: 'Small Club',
					total_event_count: 2,
					events: makePreviewEvents(2)
				},
				{
					id: 'g-large',
					slug: 'large-club',
					name: 'Large Club',
					total_event_count: 5,
					events: makePreviewEvents(3)
				}
			]
		}
	});

	const populatedDoc = parseDocument(populatedBody);
	const h2Texts = findTags(populatedDoc, (el) => el.name === 'h2').map(getText);
	assert.equal(
		h2Texts.includes('Search by name or location'),
		false,
		'Expected redundant search h2 to be removed'
	);
	assert.match(populatedBody, /7 upcoming events/i, 'Expected totalGroupEvents to sum 2 + 5 = 7');

	const allEventsLinks = findTags(
		populatedDoc,
		(el) => el.name === 'a' && getText(el) === 'All events'
	);
	assert.equal(allEventsLinks.length, 1, 'Expected All events CTA only on group with > 3 events');
	assert.equal(allEventsLinks[0].attribs.href, '/volunteer/groups/large-club');

	// Empty state
	const { body: emptyBody } = renderComponent(VolunteerGroupsDirectoryPage, {
		data: { groups: [] }
	});
	const emptyDoc = parseDocument(emptyBody);
	assert.equal(
		findTags(emptyDoc, (el) => el.name === 'input' && el.attribs.id === 'search-groups').length,
		0,
		'Expected search input to be hidden when zero upcoming group events exist'
	);
	assert.doesNotMatch(emptyBody, /Active Groups/i);
	const emptyLinks = findTags(emptyDoc, (el) => el.name === 'a').map((a) => a.attribs.href);
	assert.equal(
		emptyLinks.includes('/get-involved'),
		true,
		'Expected /get-involved link on empty hub'
	);
	assert.equal(
		emptyLinks.includes('/volunteer'),
		false,
		'Expected empty /volunteer/groups not to link to empty /volunteer'
	);
});

test('/volunteer/shifts renders signed-out review and login banners with returnTo, anchors highlighted shifts with solid styling, gates Confirm and Reschedule, and uses native cancel dialog', () => {
	// Signed-out review_confirm link renders violet banner and confirm-specific sign-in guidance
	mockPageState.url = new URL('https://3fp.org/volunteer/shifts?shift=42&notice=review_confirm');
	const { body: reviewConfirmBody } = renderComponent(VolunteerShiftsPage, {
		data: {
			user: null,
			notice: 'review_confirm',
			feedback: {
				type: 'info',
				message: 'Review your highlighted shift before confirming it.'
			},
			highlightedShiftId: 42,
			upcomingEvents: [],
			pastEvents: [],
			confirmWindowHours: 48
		},
		form: null
	});
	assert.match(reviewConfirmBody, /bg-secondary-500/);
	assert.match(reviewConfirmBody, /Review your highlighted shift before confirming it\./);
	assert.match(reviewConfirmBody, /Sign in to confirm your shift/);
	assert.match(reviewConfirmBody, /Sign in to review shift/);

	// Signed-out review_cancel link renders violet banner and cancel-specific sign-in guidance
	mockPageState.url = new URL('https://3fp.org/volunteer/shifts?shift=42&notice=review_cancel');
	const { body: reviewCancelBody } = renderComponent(VolunteerShiftsPage, {
		data: {
			user: null,
			notice: 'review_cancel',
			feedback: {
				type: 'info',
				message: 'Review your highlighted shift before cancelling it.'
			},
			highlightedShiftId: 42,
			upcomingEvents: [],
			pastEvents: [],
			confirmWindowHours: 48
		},
		form: null
	});
	assert.match(reviewCancelBody, /bg-secondary-500/);
	assert.match(reviewCancelBody, /Review your highlighted shift before cancelling it\./);
	assert.match(reviewCancelBody, /Sign in to cancel your shift/);
	assert.match(reviewCancelBody, /Sign in to review shift/);

	// Signed-out login_required link renders violet banner and standard sign-in guidance
	mockPageState.url = new URL('https://3fp.org/volunteer/shifts?shift=42&notice=login_required');
	const { body: loginRequiredBody } = renderComponent(VolunteerShiftsPage, {
		data: {
			user: null,
			notice: 'login_required',
			feedback: {
				type: 'info',
				message: 'Please sign in to manage your volunteer shifts.'
			},
			highlightedShiftId: 42,
			upcomingEvents: [],
			pastEvents: [],
			confirmWindowHours: 48
		},
		form: null
	});
	assert.match(loginRequiredBody, /bg-secondary-500/);
	assert.match(loginRequiredBody, /Please sign in to manage your volunteer shifts\./);
	assert.match(loginRequiredBody, /Sign in to see your shifts/);

	// Signed-in state with one blocked/non-reschedulable shift and one confirmable/reschedulable highlighted shift
	const { body: signedInBody } = renderComponent(VolunteerShiftsPage, {
		data: {
			user: { id: 'user-1', email: 'volunteer@example.org' },
			feedback: {
				type: 'info',
				message: 'Review your highlighted shift before cancelling it.'
			},
			highlightedShiftId: 42,
			confirmWindowHours: 48,
			upcomingEvents: [
				{
					event: {
						id: 'ev-1',
						slug: 'spring-open-streets',
						title: 'Spring Open Streets',
						event_start: FUTURE_START,
						event_end: FUTURE_END,
						timezone: 'America/Phoenix',
						location_name: 'Downtown'
					},
					availableShifts: [
						{
							shift: {
								id: 'shift-alt',
								opportunity_id: 'opp-1',
								starts_at: FUTURE_START,
								ends_at: FUTURE_END
							},
							opportunity: { id: 'opp-1', title: 'Intersection Marshal' },
							remaining: 3
						}
					],
					assignments: [
						{
							id: 41,
							assignment: {
								id: 41,
								shift_id: 'shift-1',
								status: 'approved',
								confirmed_at: null,
								cancelled_at: null
							},
							shift: { id: 'shift-1', starts_at: FUTURE_START, ends_at: FUTURE_END },
							opportunity: { id: 'opp-1', title: 'Early Shift' },
							statusLabel: 'Approved',
							canConfirm: false,
							canCancel: true,
							canUncancel: false,
							canReschedule: false,
							confirmBlockedReason: 'too_early'
						},
						{
							id: 42,
							assignment: {
								id: 42,
								shift_id: 'shift-2',
								status: 'approved',
								confirmed_at: null,
								cancelled_at: null
							},
							shift: { id: 'shift-2', starts_at: FUTURE_START, ends_at: FUTURE_END },
							opportunity: { id: 'opp-1', title: 'Highlighted Shift' },
							statusLabel: 'Approved',
							canConfirm: true,
							canCancel: true,
							canUncancel: false,
							canReschedule: true,
							confirmBlockedReason: null
						}
					]
				}
			],
			pastEvents: []
		},
		form: null
	});

	assert.match(signedInBody, /Review your highlighted shift before cancelling it\./);

	const signedInDoc = parseDocument(signedInBody);
	const shift41 = findTags(signedInDoc, (el) => el.attribs.id === 'shift-41')[0];
	const shift42 = findTags(signedInDoc, (el) => el.attribs.id === 'shift-42')[0];
	assert.ok(shift41, 'Expected #shift-41 anchor');
	assert.ok(shift42, 'Expected #shift-42 anchor');

	assert.match(shift42.attribs.class || '', /\bbg-surface-900\b/);
	assert.match(shift42.attribs.class || '', /\bborder-l-4\b/);
	assert.match(shift42.attribs.class || '', /\bborder-primary-500\b/);
	assert.doesNotMatch(signedInBody, /bg-secondary-500\/20/);

	// Shift 41 has canConfirm=false and canReschedule=false -> no Confirm button, no Reschedule button
	const shift41Buttons = findTags(shift41, (el) => el.name === 'button').map(getText);
	assert.equal(
		shift41Buttons.includes('Confirm'),
		false,
		'Expected disabled Confirm button to be omitted'
	);
	assert.equal(
		shift41Buttons.includes('Reschedule'),
		false,
		'Expected Reschedule panel to honor canReschedule=false'
	);
	assert.equal(shift41Buttons.includes('Cancel'), true);

	// Shift 42 has canConfirm=true and canReschedule=true -> Confirm and Reschedule rendered
	const shift42Buttons = findTags(shift42, (el) => el.name === 'button');
	const shift42ButtonLabels = shift42Buttons.map(getText);
	assert.equal(shift42ButtonLabels.includes('Confirm'), true);
	const rescheduleButton = shift42Buttons.find((btn) => getText(btn).includes('Reschedule'));
	assert.ok(rescheduleButton, 'Expected Reschedule disclosure button on shift 42');
	assert.equal(rescheduleButton.attribs['aria-expanded'], 'false');
	assert.equal(
		rescheduleButton.attribs['aria-controls'],
		undefined,
		'Collapsed Reschedule button must not reference an absent form'
	);

	// Cancel form exists only inside the native <dialog>, not directly inside shift rows
	const rowCancelForms = findTags(
		shift42,
		(el) => el.name === 'form' && el.attribs.action === '?/cancel'
	);
	assert.equal(
		rowCancelForms.length,
		0,
		'Expected row Cancel button not to submit ?/cancel directly'
	);

	const dialogs = findTags(signedInDoc, (el) => el.name === 'dialog');
	assert.equal(dialogs.length, 1, 'Expected native cancel confirmation <dialog>');
	const dialogCancelForms = findTags(
		dialogs[0],
		(el) => el.name === 'form' && el.attribs.action === '?/cancel'
	);
	assert.equal(dialogCancelForms.length, 1, 'Expected ?/cancel form inside confirmation <dialog>');

	// Submission error banner renders with role="alert"
	const { body: errorBody } = renderComponent(VolunteerShiftsPage, {
		data: {
			user: { id: 'u-1', email: 'alex@example.com' },
			feedback: null,
			highlightedShiftId: null,
			notice: null,
			confirmWindowHours: 48,
			upcomingEvents: [],
			pastEvents: []
		},
		form: { error: 'Unable to reschedule shift right now.' }
	});
	const errorDoc = parseDocument(errorBody);
	const submissionAlerts = findTags(
		errorDoc,
		(el) =>
			el.attribs.role === 'alert' && getText(el).includes('Unable to reschedule shift right now.')
	);
	assert.equal(
		submissionAlerts.length,
		1,
		'Expected submissionError banner on /volunteer/shifts to expose role="alert"'
	);

	const shiftsSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/shifts/+page.svelte'),
		'utf8'
	);
	assert.match(shiftsSource, /\buse:enhance\b/);
	assert.match(shiftsSource, /\(prefers-reduced-motion: reduce\)/);
	assert.match(shiftsSource, /new CustomEvent\('open-login',\s*\{\s*detail:\s*\{\s*returnTo:/);
	assert.match(
		shiftsSource,
		/aria-controls=\{isRescheduleOpen\(record\.id\)\s*\?\s*`reschedule-form-\$\{record\.id\}`\s*:\s*undefined\}/,
		'Expected Reschedule button to set aria-controls to reschedule-form-${record.id}'
	);
	assert.match(
		shiftsSource,
		/<form[\s\S]*?id=\{`reschedule-form-\$\{record\.id\}`\}[\s\S]*?action="\?\/reschedule"/,
		'Expected revealed reschedule <form> to expose matching id reschedule-form-${record.id}'
	);
	assert.match(
		shiftsSource,
		/<select[\s\S]*?id=\{`reschedule-\$\{record\.id\}`\}/,
		'Expected shift <select> to keep distinct id reschedule-${record.id} without colliding with the form id'
	);
});

test('/volunteer/hosted eliminates preset-tonal-* classes, defaults to Upcoming tab alongside Drafts and Past & Cancelled, and hides View/Manage on drafts', () => {
	const hostedSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/hosted/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(hostedSource, /\bpreset-tonal-/);
	assert.doesNotMatch(hostedSource, /\brounded-/);

	// Verify draft branch in template omits View and Manage links
	const draftBranchMatch = hostedSource.match(
		/\{#if draft\}([\s\S]*?)\{:else if activeTab === 'upcoming'\}/
	);
	assert.ok(draftBranchMatch, 'Expected explicit {#if draft} action branch');
	assert.doesNotMatch(draftBranchMatch[1], />View<|\/manage\b|>Manage</);
	assert.match(draftBranchMatch[1], />Edit</);
	assert.match(draftBranchMatch[1], />Clone</);
	assert.match(draftBranchMatch[1], />Delete</);

	mockPageState.url = new URL('https://3fp.org/volunteer/hosted');

	const { body } = renderComponent(VolunteerHostedPage, {
		data: {
			hostedEvents: [
				{
					id: 'up-1',
					slug: 'upcoming-rodeo',
					title: 'Upcoming Rodeo',
					status: 'published',
					event_start: FUTURE_START,
					event_end: FUTURE_END,
					hostGroup: { id: 'g1', slug: 'tb', name: 'Bike Tempe' }
				},
				{
					id: 'dr-1',
					slug: 'draft-clinic',
					title: 'Draft Clinic',
					status: 'draft',
					event_start: FUTURE_START,
					event_end: FUTURE_END,
					hostGroup: null
				},
				{
					id: 'past-1',
					slug: 'past-cleanup',
					title: 'Past Cleanup',
					status: 'published',
					event_start: PAST_START,
					event_end: PAST_END,
					hostGroup: null
				},
				{
					id: 'canc-1',
					slug: 'cancelled-social',
					title: 'Cancelled Social',
					status: 'cancelled',
					event_start: FUTURE_START,
					event_end: FUTURE_END,
					hostGroup: null
				}
			]
		}
	});

	const doc = parseDocument(body);
	const tabButtons = findTags(
		doc,
		(el) => el.name === 'button' && el.attribs['aria-pressed'] !== undefined
	);
	assert.deepEqual(
		tabButtons.map((btn) => ({
			text: getText(btn),
			pressed: btn.attribs['aria-pressed']
		})),
		[
			{ text: 'Upcoming 1', pressed: 'true' },
			{ text: 'Drafts 1', pressed: 'false' },
			{ text: 'Past & Cancelled 2', pressed: 'false' }
		]
	);

	// Default tab renders only Upcoming Rodeo
	assert.match(body, /Upcoming Rodeo/);
	assert.doesNotMatch(body, /Draft Clinic/);
	assert.doesNotMatch(body, /Past Cleanup/);
	assert.doesNotMatch(body, /Cancelled Social/);
});

test('volunteer confirmation dialogs adopt shared modal helpers, aria-describedby, busy Escape guards, and viewport height caps', () => {
	const shiftsSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/shifts/+page.svelte'),
		'utf8'
	);
	const hostedSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/hosted/+page.svelte'),
		'utf8'
	);
	const editSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/[slug]/edit/+page.svelte'),
		'utf8'
	);

	for (const [label, source, descId] of [
		['/volunteer/shifts', shiftsSource, 'cancel-shift-dialog-desc'],
		['/volunteer/hosted', hostedSource, 'delete-draft-dialog-desc'],
		['/volunteer/[slug]/edit', editSource, 'confirm-published-deletions-desc']
	]) {
		assert.match(
			source,
			/\bacquireDocumentScrollLock\b/,
			`${label}: expected acquireDocumentScrollLock import`
		);
		assert.match(
			source,
			/\bisDialogBackdropClick\b/,
			`${label}: expected isDialogBackdropClick import`
		);
		assert.match(source, /\brestoreDialogFocus\b/, `${label}: expected restoreDialogFocus import`);
		assert.match(source, /\bonDestroy\(/, `${label}: expected onDestroy scroll-lock cleanup`);
		assert.match(
			source,
			new RegExp(`aria-describedby="${descId}"`),
			`${label}: expected aria-describedby="${descId}" on <dialog>`
		);
		assert.match(
			source,
			new RegExp(`id="${descId}"`),
			`${label}: expected matching description element #${descId}`
		);
		assert.match(
			source,
			/max-h-\[calc\(100dvh-2rem\)\][\s\S]*?overflow-y-auto[\s\S]*?overscroll-contain/,
			`${label}: expected viewport height cap and overscroll containment on <dialog>`
		);
		assert.match(source, /\boncancel=/, `${label}: expected oncancel handler on <dialog>`);
		assert.match(source, /\bonkeydown=/, `${label}: expected onkeydown Escape guard on <dialog>`);
		assert.match(source, /\bonclick=/, `${label}: expected onclick backdrop handler on <dialog>`);
	}
});

test('VolunteerEventsExplorer omits -m-4 and both /volunteer and /volunteer/groups/[slug] apply -m-4 once at the route wrapper', () => {
	const hasClassToken = (el, token) =>
		String(el?.attribs?.class || '')
			.split(/\s+/)
			.includes(token);

	const sampleEvent = {
		id: 'ev-margin-1',
		slug: 'margin-check-event',
		title: 'Margin Check Event',
		summary: 'Check full-bleed alignment.',
		event_start: FUTURE_START,
		event_end: FUTURE_END,
		timezone: 'America/Phoenix',
		location_name: 'Tempe Beach Park',
		host_group_id: 'grp-1',
		event_type_slug: 'outreach',
		status: 'published'
	};
	const sampleGroup = {
		id: 'grp-1',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		tagline: 'Better biking in Tempe',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		website_url: 'https://biketempe.org'
	};

	// 1. Standalone VolunteerEventsExplorer omits -m-4 and includes min-w-0
	mockPageState.url = new URL('https://3fp.org/volunteer');
	const { body: explorerBody } = renderComponent(VolunteerEventsExplorer, {
		eventsData: [sampleEvent],
		hostGroupsData: [sampleGroup],
		eventTypesData: [{ slug: 'outreach', event_type: 'Outreach' }],
		opportunitiesData: [{ id: 'opp-1', event_id: 'ev-margin-1' }]
	});
	const explorerDoc = parseDocument(explorerBody);
	const standaloneRoot = findTags(explorerDoc, (el) => hasClassToken(el, 'volunteer-hub-page'));
	assert.equal(standaloneRoot.length, 1, 'Expected one .volunteer-hub-page container');
	assert.equal(
		hasClassToken(standaloneRoot[0], '-m-4'),
		false,
		'Expected .volunteer-hub-page to omit -m-4'
	);
	assert.equal(
		hasClassToken(standaloneRoot[0], 'min-w-0'),
		true,
		'Expected .volunteer-hub-page to include min-w-0'
	);

	// 2. /volunteer and /volunteer?auth=required apply -m-4 exactly once at the route wrapper
	for (const url of ['https://3fp.org/volunteer', 'https://3fp.org/volunteer?auth=required']) {
		mockPageState.url = new URL(url);
		const { body } = renderComponent(VolunteerHubPage, {
			data: {
				user: null,
				events: [sampleEvent],
				hostGroups: [sampleGroup],
				eventTypes: [{ slug: 'outreach', event_type: 'Outreach' }],
				volunteer_opportunities: [{ id: 'opp-1', event_id: 'ev-margin-1' }]
			}
		});
		const doc = parseDocument(body);
		const negativeMarginNodes = findTags(doc, (el) => hasClassToken(el, '-m-4'));
		assert.equal(
			negativeMarginNodes.length,
			1,
			`Expected exactly one -m-4 route wrapper on ${url}`
		);
		const explorerNodes = findTags(doc, (el) => hasClassToken(el, 'volunteer-hub-page'));
		assert.equal(explorerNodes.length, 1, `Expected one .volunteer-hub-page on ${url}`);
		assert.equal(
			hasClassToken(explorerNodes[0], '-m-4'),
			false,
			`Expected .volunteer-hub-page to omit -m-4 on ${url}`
		);
		if (url.includes('auth=required')) {
			assert.match(body, /Sign in to continue/);
		}
	}

	// 3. /volunteer/groups/[slug] applies -m-4 once via FullBleedShell with and without group
	mockPageState.url = new URL('https://3fp.org/volunteer/groups/tempe-bicycle-action-group');
	for (const group of [sampleGroup, null]) {
		const { body } = renderComponent(VolunteerGroupPage, {
			data: {
				group,
				events: [sampleEvent],
				hostGroups: group ? [group] : [],
				eventTypes: [{ slug: 'outreach', event_type: 'Outreach' }],
				volunteer_opportunities: [{ id: 'opp-1', event_id: 'ev-margin-1' }]
			}
		});
		const doc = parseDocument(body);
		const negativeMarginNodes = findTags(doc, (el) => hasClassToken(el, '-m-4'));
		assert.equal(
			negativeMarginNodes.length,
			1,
			`Expected exactly one -m-4 route wrapper on /volunteer/groups/[slug] (group=${Boolean(group)})`
		);
		const innerHeroNegMargin = findTags(
			doc,
			(el) => hasClassToken(el, '-mx-4') && hasClassToken(el, '-mt-4')
		);
		assert.equal(
			innerHeroNegMargin.length,
			0,
			'Expected inner -mx-4 -mt-4 wrapper around GroupHeroCard to be removed'
		);
		const explorerNodes = findTags(doc, (el) => hasClassToken(el, 'volunteer-hub-page'));
		assert.equal(explorerNodes.length, 1);
		assert.equal(
			hasClassToken(explorerNodes[0], '-m-4'),
			false,
			'Expected .volunteer-hub-page to omit -m-4 on /volunteer/groups/[slug]'
		);
	}
});

test('volunteer/new, CommunicationsStep, and volunteer/[slug] pre-mount LiveStatusRegion, expose alert roles, wire all five disclosure toggles, and transfer focus on signup completion', () => {
	// 1. /volunteer/new SSR checks
	mockPageState.url = new URL('https://3fp.org/volunteer/new');
	const { body: newBody } = renderComponent(VolunteerNewPage, {
		data: {
			currentUser: { id: 'organizer-1', email: 'organizer@example.org' },
			hostGroups: [],
			ownerGroupIds: [],
			eventTypes: [{ slug: 'ride', event_type: 'Ride Support', description: 'Support rides' }],
			sponsorshipGroupId: null
		}
	});
	const newDoc = parseDocument(newBody);
	const cloneLiveRegion = findTags(
		newDoc,
		(el) =>
			el.attribs.id === 'volunteer-clone-live-status' &&
			el.attribs.role === 'status' &&
			el.attribs['aria-live'] === 'polite'
	);
	assert.equal(
		cloneLiveRegion.length,
		1,
		'Expected /volunteer/new to pre-mount #volunteer-clone-live-status polite LiveStatusRegion'
	);
	const cloneToggle = findTags(
		newDoc,
		(el) => el.name === 'button' && /Clone Event/i.test(getText(el))
	)[0];
	assert.ok(cloneToggle, 'Expected Clone Event disclosure button on /volunteer/new');
	assert.equal(cloneToggle.attribs['aria-expanded'], 'false');
	assert.equal(
		cloneToggle.attribs['aria-controls'],
		undefined,
		'Collapsed Clone Event button must not emit aria-controls for an unmounted panel'
	);

	const newSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/new/+page.svelte'),
		'utf8'
	);
	assert.match(
		newSource,
		/<LiveStatusRegion[\s\S]*?id="volunteer-clone-live-status"[\s\S]*?message=\{cloneSuccess\}[\s\S]*?announceKey=\{cloneStatusSeq\}/
	);
	assert.match(
		newSource,
		/\{#if cloneSuccess\}\s*<p(?![^>]*role="status")[^>]*>\s*\{cloneSuccess\}\s*<\/p>/
	);
	assert.match(newSource, /\{#if cloneApplyError\}\s*<p[^>]*role="alert"[^>]*>/);
	assert.match(newSource, /\{#if cloneSearchError\}\s*<p[^>]*role="alert"[^>]*>/);
	assert.match(
		newSource,
		/aria-controls=\{cloneSearchOpen \? 'volunteer-clone-search-panel' : undefined\}/
	);
	assert.match(newSource, /<section[\s\S]*?id="volunteer-clone-search-panel"/);

	// 2. CommunicationsStep SSR checks
	const { body: commsBody } = renderComponent(CommunicationsStep, {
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
		eventDetails: { title: 'Tempe Bike Valet', timezone: 'America/Phoenix' },
		eventEmails: [
			{
				id: 'email-1',
				emailType: 'reminder',
				subject: 'Reminder',
				body: 'See you soon',
				sendOffsetMinutes: -1440
			},
			{
				id: 'sent:2026-06-01',
				emailType: 'immediate',
				subject: 'Check-in update',
				body: 'Meet at the tent.',
				lastSentAt: '2026-06-01T15:00:00.000Z'
			}
		]
	});
	const commsDoc = parseDocument(commsBody);
	const commsLiveRegions = findTags(
		commsDoc,
		(el) => el.attribs.role === 'status' && el.attribs['aria-live'] === 'polite'
	);
	assert.equal(
		commsLiveRegions.length,
		1,
		'Expected CommunicationsStep to pre-mount exactly one polite LiveStatusRegion'
	);
	const targetStatusFieldsets = findTags(
		commsDoc,
		(el) =>
			el.name === 'fieldset' &&
			findTags(el, (child) => child.name === 'legend' && /Target Statuses/.test(getText(child)))
				.length === 1
	);
	assert.equal(
		targetStatusFieldsets.length,
		1,
		'Expected Target Statuses pills to be grouped in a <fieldset> with <legend>Target Statuses</legend>'
	);
	const statusPillLabels = findTags(
		targetStatusFieldsets[0],
		(el) => el.name === 'label' && findTags(el, (child) => child.name === 'input').length === 1
	);
	assert.equal(statusPillLabels.length, 5, 'Expected 5 Target Statuses pill labels');
	for (const pillLabel of statusPillLabels) {
		const cls = pillLabel.attribs.class || '';
		assert.match(cls, /\bhas-\[:focus-visible\]:outline-2\b/);
		assert.match(cls, /\bhas-\[:focus-visible\]:outline-offset-2\b/);
	}
	const aiComposerToggles = findTags(
		commsDoc,
		(el) => el.name === 'button' && /Compose with AI/.test(getText(el))
	);
	assert.equal(
		aiComposerToggles.length,
		2,
		'Expected immediate and scheduled AI composer disclosure buttons'
	);
	for (const toggle of aiComposerToggles) {
		assert.equal(toggle.attribs['aria-expanded'], 'false');
		assert.equal(
			toggle.attribs['aria-controls'],
			undefined,
			'Collapsed AI composer toggle must not emit aria-controls for an unmounted panel'
		);
	}
	const sentHistoryToggles = findTags(
		commsDoc,
		(el) => el.name === 'button' && /Check-in update/.test(getText(el))
	);
	assert.equal(sentHistoryToggles.length, 1, 'Expected Sent History disclosure button');
	assert.equal(sentHistoryToggles[0].attribs['aria-expanded'], 'false');
	assert.equal(
		sentHistoryToggles[0].attribs['aria-controls'],
		undefined,
		'Collapsed Sent History toggle must not emit aria-controls for an unmounted panel'
	);
	const toggleTracks = findTags(
		commsDoc,
		(el) =>
			el.name === 'span' &&
			el.attribs['aria-hidden'] === 'true' &&
			/\bpeer-focus-visible:outline-2\b/.test(el.attribs.class || '') &&
			/\bpeer-focus-visible:outline-offset-2\b/.test(el.attribs.class || '')
	);
	assert.ok(
		toggleTracks.length >= 1,
		'Expected Toggle switch track to include peer-focus-visible:outline-2 and peer-focus-visible:outline-offset-2'
	);
	const { body: zeroRecipientCommsBody } = renderComponent(CommunicationsStep, {
		showImmediateEmailOption: true,
		showScheduledEmailsSection: false,
		showCustomQuestionsSection: false,
		showAiComposer: false,
		volunteerCounts: {
			total: 0,
			approved: 0,
			pending: 0,
			waitlisted: 0,
			checkedIn: 0,
			declined: 0
		},
		eventDetails: { title: 'Tempe Bike Valet', timezone: 'America/Phoenix' },
		eventEmails: []
	});
	const zeroRecipientDoc = parseDocument(zeroRecipientCommsBody);
	const zeroRecipientWarnings = findTags(
		zeroRecipientDoc,
		(el) =>
			el.attribs.role === 'status' &&
			el.attribs['aria-live'] === 'polite' &&
			/No volunteers match the selected statuses/.test(getText(el))
	);
	assert.equal(
		zeroRecipientWarnings.length,
		1,
		'Expected zero-recipient warning to expose role="status" and aria-live="polite" when no volunteers match'
	);
	const mergeTagToggles = findTags(
		commsDoc,
		(el) => el.name === 'button' && /^Toggle preview for /.test(el.attribs['aria-label'] || '')
	);
	assert.ok(mergeTagToggles.length > 0, 'Expected merge-tag preview toggle buttons');
	for (const toggle of mergeTagToggles) {
		assert.equal(toggle.attribs['aria-expanded'], 'false');
		assert.equal(
			toggle.attribs['aria-controls'],
			undefined,
			'Collapsed merge-tag preview toggle must not emit aria-controls for an unmounted panel'
		);
	}

	const commsSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/volunteer/CommunicationsStep.svelte'),
		'utf8'
	);
	assert.match(
		commsSource,
		/<LiveStatusRegion\s+message=\{liveSuccessMessage\}\s+announceKey=\{liveSuccessSeq\}\s*\/>/
	);
	assert.match(commsSource, /\{#if error\}\s*<p[^>]*role="alert"[^>]*>\{error\}<\/p>/);
	assert.match(
		commsSource,
		/\{#if feedback\.error\}\s*<p[^>]*role="alert"[^>]*>\{feedback\.error\}<\/p>/
	);
	assert.match(
		commsSource,
		/\{#if feedback\.success\}\s*<p(?![^>]*role="status")[^>]*>\{feedback\.success\}<\/p>/
	);
	assert.match(commsSource, /aria-controls=\{previewOpen \? previewPanelId : undefined\}/);
	assert.match(commsSource, /\{#if previewOpen\}\s*<div\s+id=\{previewPanelId\}/);
	assert.match(commsSource, /aria-controls=\{open \? drawerId : undefined\}/);
	assert.match(commsSource, /\{#if showAiComposer && open\}\s*<div\s+id=\{drawerId\}/);
	assert.match(commsSource, /aria-controls=\{historyOpen \? historyPanelId : undefined\}/);
	assert.match(commsSource, /\{#if historyOpen\}\s*<div\s+id=\{historyPanelId\}/);

	// 3. /volunteer/[slug] SSR checks
	mockPageState.url = new URL('https://3fp.org/volunteer/spring-bike-valet');
	const longDescription =
		'Join our community bike valet team to welcome riders, tag bicycles securely, and keep the corral running smoothly throughout the festival. '.repeat(
			5
		);
	const { body: slugBody } = renderComponent(VolunteerEventDetailPage, {
		data: {
			user: { id: 'vol-1', email: 'rider@example.org', user_metadata: { full_name: 'Alex Rider' } },
			eventFinished: false,
			organizerEmail: 'organizer@example.org',
			hostGroup: null,
			event: {
				id: 'ev-slug-1',
				slug: 'spring-bike-valet',
				title: 'Spring Bike Valet',
				summary: 'Secure bike parking downtown.',
				description: longDescription,
				event_start: FUTURE_START,
				event_end: FUTURE_END,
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
							starts_at: FUTURE_START,
							ends_at: FUTURE_END,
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
	});
	const slugDoc = parseDocument(slugBody);
	const slugLiveRegions = findTags(
		slugDoc,
		(el) =>
			el.attribs.id === 'volunteer-signup-live-status' &&
			el.attribs.role === 'status' &&
			el.attribs['aria-live'] === 'polite'
	);
	assert.equal(
		slugLiveRegions.length,
		1,
		'Expected /volunteer/[slug] to pre-mount #volunteer-signup-live-status polite LiveStatusRegion'
	);

	// Overview disclosure points to always-mounted #volunteer-event-overview-details
	const overviewToggle = findTags(
		slugDoc,
		(el) =>
			el.name === 'button' && el.attribs['aria-controls'] === 'volunteer-event-overview-details'
	)[0];
	assert.ok(overviewToggle, 'Expected overview disclosure button with aria-controls');
	assert.equal(overviewToggle.attribs['aria-expanded'], 'false');
	assert.equal(
		findTags(slugDoc, (el) => el.attribs.id === 'volunteer-event-overview-details').length,
		1,
		'Expected #volunteer-event-overview-details panel in DOM'
	);

	// Opportunity description disclosure points to always-mounted #opportunity-description-opp-1
	const oppToggle = findTags(
		slugDoc,
		(el) => el.name === 'button' && el.attribs['aria-controls'] === 'opportunity-description-opp-1'
	)[0];
	assert.ok(oppToggle, 'Expected opportunity description disclosure button with aria-controls');
	assert.equal(oppToggle.attribs['aria-expanded'], 'false');
	assert.equal(
		findTags(slugDoc, (el) => el.attribs.id === 'opportunity-description-opp-1').length,
		1,
		'Expected #opportunity-description-opp-1 panel in DOM'
	);

	// Have a question? disclosure omits aria-controls when collapsed
	const questionToggle = findTags(
		slugDoc,
		(el) => el.name === 'button' && /Have a question\?/i.test(getText(el))
	)[0];
	assert.ok(questionToggle, 'Expected Have a question? disclosure button');
	assert.equal(questionToggle.attribs['aria-expanded'], 'false');
	assert.equal(
		questionToggle.attribs['aria-controls'],
		undefined,
		'Collapsed Have a question? button must not emit aria-controls for an unmounted panel'
	);

	const slugSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/[slug]/+page.svelte'),
		'utf8'
	);
	assert.match(slugSource, /import \{ tick \} from 'svelte';/);
	assert.match(
		slugSource,
		/<LiveStatusRegion[\s\S]*?id="volunteer-signup-live-status"[\s\S]*?message=\{bulkSubmit\.success\}[\s\S]*?announceKey=\{bulkStatusSeq\}/
	);
	assert.match(
		slugSource,
		/id="signup-success-heading"[\s\S]*?bind:this=\{signupSuccessHeadingEl\}[\s\S]*?tabindex="-1"/
	);
	assert.match(
		slugSource,
		/await tick\(\);\s*if \(signupSuccessHeadingEl instanceof HTMLElement\) \{\s*signupSuccessHeadingEl\.focus\(\);/
	);
	assert.match(
		slugSource,
		/aria-controls=\{showQuestion \? 'volunteer-question-panel' : undefined\}/
	);
	assert.match(slugSource, /\{#if showQuestion\}\s*<div[\s\S]*?id="volunteer-question-panel"/);
});
