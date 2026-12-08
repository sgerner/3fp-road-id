import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { VOLUNTEER_PORTAL_PATH } from '../email/branding.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(specifier, context);
		}
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = false;'
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
			};
		}
		if (specifier.startsWith('#lib/')) {
			const relTarget = path.extname(specifier) ? specifier.slice(5) : `${specifier.slice(5)}.js`;
			return nextResolve(pathToFileURL(path.join(repoRoot, 'src/lib', relTarget)).href, context);
		}
		if (
			(specifier.startsWith('./') || specifier.startsWith('../')) &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file://')
		) {
			return nextResolve(`${specifier}.js`, context);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.startsWith('file://') && url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = readFileSync(filename, 'utf8');
			const compiled = compile(source, { filename, generate: 'server' });
			return {
				format: 'module',
				shortCircuit: true,
				source: compiled.js.code
			};
		}
		return nextLoad(url, context);
	}
});

const volunteersModule = await import('../services/volunteers.js');
const mergeTagsModule = await import('../volunteer/merge-tags.js');

const mergeTagsPath = path.join(repoRoot, 'src/lib/volunteer/merge-tags.js');
const communicationsStepPath = path.join(
	repoRoot,
	'src/lib/components/volunteer/CommunicationsStep.svelte'
);
const volunteerNewPagePath = path.join(repoRoot, 'src/routes/volunteer/new/+page.svelte');

test('volunteers.js exports only the 34 active client wrappers', async () => {
	const expectedExports = [
		'createVolunteerCustomQuestion',
		'createVolunteerEvent',
		'createVolunteerEventEmail',
		'createVolunteerOpportunity',
		'createVolunteerShift',
		'createVolunteerSignup',
		'createVolunteerSignupResponse',
		'createVolunteerSignupShift',
		'deleteVolunteerCustomQuestion',
		'deleteVolunteerEvent',
		'deleteVolunteerEventEmail',
		'deleteVolunteerOpportunity',
		'deleteVolunteerShift',
		'deleteVolunteerSignupResponse',
		'deleteVolunteerSignupShift',
		'getVolunteerCustomQuestion',
		'getVolunteerEvent',
		'getVolunteerEventEmail',
		'getVolunteerOpportunity',
		'getVolunteerShift',
		'listVolunteerCustomQuestions',
		'listVolunteerEventEmails',
		'listVolunteerEvents',
		'listVolunteerOpportunities',
		'listVolunteerShifts',
		'saveVolunteerEventGraph',
		'updateVolunteerCustomQuestion',
		'updateVolunteerEvent',
		'updateVolunteerEventEmail',
		'updateVolunteerOpportunity',
		'updateVolunteerShift',
		'updateVolunteerSignup',
		'updateVolunteerSignupResponse',
		'updateVolunteerSignupShift'
	];

	assert.deepEqual(Object.keys(volunteersModule).sort(), expectedExports);

	const removedExports = [
		'VOLUNTEER_TABLES',
		'callVolunteerApi',
		'volunteerEventsApi',
		'volunteerOpportunitiesApi',
		'volunteerShiftsApi',
		'volunteerSignupsApi',
		'volunteerSignupShiftsApi',
		'volunteerCustomQuestionsApi',
		'volunteerSignupResponsesApi',
		'volunteerEventEmailsApi',
		'listVolunteerSignups',
		'getVolunteerSignup',
		'deleteVolunteerSignup',
		'listVolunteerSignupShifts',
		'getVolunteerSignupShift',
		'listVolunteerSignupResponses',
		'getVolunteerSignupResponse',
		'volunteerApi'
	];
	for (const removedName of removedExports) {
		assert.equal(
			Object.hasOwn(volunteersModule, removedName),
			false,
			`expected ${removedName} not to be exported from volunteers.js`
		);
	}

	const requests = [];
	const mockFetch = async (url, init) => {
		requests.push({ url, init });
		return new Response(JSON.stringify({ data: [{ id: 'evt-1' }] }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});
	};

	const result = await volunteersModule.listVolunteerEvents({
		fetch: mockFetch,
		query: { slug: 'spring-ride' }
	});
	assert.deepEqual(result, { data: [{ id: 'evt-1' }] });
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, '/api/v1/volunteer-events?slug=spring-ride');
	assert.equal(requests[0].init.method, 'GET');
});

test('merge-tags.js exports only the 7 active helpers/constants and keeps portal URLs intact', async () => {
	const expectedExports = [
		'VOLUNTEER_MERGE_TAGS',
		'buildShiftCalendarBlocks',
		'createMergeContext',
		'createPreviewContext',
		'getMergeTagExample',
		'renderEmailBody',
		'renderSubject'
	];

	assert.deepEqual(Object.keys(mergeTagsModule).sort(), expectedExports);
	assert.equal(Object.hasOwn(mergeTagsModule, 'VOLUNTEER_PORTAL_PATH'), false);

	const mergeTagsSource = await readFile(mergeTagsPath, 'utf8');
	assert.doesNotMatch(mergeTagsSource, /\bbuildHostContactBlock\b/);
	assert.doesNotMatch(mergeTagsSource, /\bbuildHostContactText\b/);

	const context = mergeTagsModule.createMergeContext({
		origin: 'https://3fp.org/',
		event: {
			slug: 'tempe-cleanup',
			title: 'Tempe Cleanup',
			hostName: 'Tempe Crew',
			contactEmail: 'crew@3fp.org'
		},
		opportunities: [
			{
				id: 'opp-1',
				title: 'Course Marshal',
				shifts: [
					{
						id: 'shift-1',
						title: 'Morning Shift',
						startsAt: '2026-05-01T15:00:00Z',
						endsAt: '2026-05-01T18:00:00Z'
					}
				]
			}
		],
		assignments: [{ id: 'assign-42', shiftId: 'shift-1' }]
	});

	assert.equal(context.portalUrl, `https://3fp.org${VOLUNTEER_PORTAL_PATH}`);
	assert.equal(context.shiftDetails.length, 1);
	assert.equal(
		context.shiftDetails[0].confirmUrl,
		`https://3fp.org${VOLUNTEER_PORTAL_PATH}/assign-42/confirm`
	);
	assert.equal(
		context.shiftDetails[0].cancelUrl,
		`https://3fp.org${VOLUNTEER_PORTAL_PATH}/assign-42/cancel`
	);
	assert.deepEqual(context.host, {
		name: 'Tempe Crew',
		email: 'crew@3fp.org',
		phone: '',
		website: ''
	});
});

test('CommunicationsStep.svelte and volunteer/new/+page.svelte drop dead helpers and compile cleanly', async () => {
	const [communicationsSource, newPageSource] = await Promise.all([
		readFile(communicationsStepPath, 'utf8'),
		readFile(volunteerNewPagePath, 'utf8')
	]);

	for (const deadHelper of ['parseOptions', 'isSentEmailOpen', 'isMergePreviewOpen']) {
		assert.doesNotMatch(
			communicationsSource,
			new RegExp(`\\b${deadHelper}\\b`),
			`expected ${deadHelper} to be removed from CommunicationsStep.svelte`
		);
	}
	assert.match(communicationsSource, /\blet openMergePreviews = \$state\(\{\}\);/);
	assert.match(communicationsSource, /\blet openSentEmails = \$state\(\{\}\);/);

	assert.doesNotMatch(
		newPageSource,
		/\bnormalizeArray\b/,
		'expected normalizeArray to be removed from src/routes/volunteer/new/+page.svelte'
	);
	assert.match(newPageSource, /\bensureArray\b/);

	const communicationsClient = compile(communicationsSource, {
		filename: communicationsStepPath,
		generate: 'client'
	});
	const communicationsServer = compile(communicationsSource, {
		filename: communicationsStepPath,
		generate: 'server'
	});
	assert.ok(communicationsClient.js.code.length > 0);
	assert.ok(communicationsServer.js.code.length > 0);

	const newPageClient = compile(newPageSource, {
		filename: volunteerNewPagePath,
		generate: 'client'
	});
	const newPageServer = compile(newPageSource, {
		filename: volunteerNewPagePath,
		generate: 'server'
	});
	assert.ok(newPageClient.js.code.length > 0);
	assert.ok(newPageServer.js.code.length > 0);
});

/**
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [acc]
 * @returns {any[]}
 */
function findDomElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findDomElements(child, predicate, acc);
		}
	}
	return acc;
}

/** @param {any} node @returns {string} */
function getDomText(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (!Array.isArray(node.children)) return '';
	return node.children.map((/** @type {any} */ child) => getDomText(child)).join('');
}

test('CommunicationsStep.svelte server render preserves immediate and scheduled composer IDs, merge-tag drawers, preview order, and disabled states', async () => {
	const { default: CommunicationsStep } =
		await import('../components/volunteer/CommunicationsStep.svelte');

	const baseProps = {
		showCustomQuestionsSection: false,
		showScheduledEmailsSection: true,
		showSectionHeaders: true,
		showHostNotifications: true,
		showSentHistory: true,
		showImmediateEmailOption: true,
		showAiComposer: true,
		eventDetails: {
			title: 'Desert Dawn Ride',
			eventStart: '2026-12-12T15:00:00Z',
			eventEnd: '2026-12-12T18:00:00Z',
			timezone: 'America/Phoenix',
			locationName: 'Papago Park'
		},
		opportunities: [
			{
				id: 'opp-1',
				title: 'Course Marshal',
				shifts: [
					{
						id: 'shift-1',
						startsAt: '2026-12-12T15:00:00Z',
						endsAt: '2026-12-12T18:00:00Z'
					}
				]
			}
		],
		emailTypeOptions: ['reminder', 'thankyou', 'follow_up', 'custom'],
		eventEmails: [
			{
				id: 'rem-1',
				emailType: 'reminder',
				sendOffsetMinutes: 1440,
				requireConfirmation: true,
				subject: 'Reminder for {{event_title}}',
				body: 'Bring water.\n\n{{shift_confirmation_block}}',
				aiComposerOpen: true,
				aiPrompt: 'Friendly day-before reminder'
			},
			{
				id: 'now-2',
				emailType: 'follow_up',
				sendOffsetMinutes: 0,
				requireConfirmation: false,
				subject: '',
				body: '',
				aiComposerOpen: false
			}
		]
	};

	// 1. Zero matching recipients: both immediate and scheduled send buttons render disabled
	const zeroCountsRender = render(CommunicationsStep, {
		props: {
			...baseProps,
			volunteerCounts: { approved: 0, checkedIn: 0, pending: 2, waitlisted: 0, declined: 0 }
		}
	});
	const zeroDoc = parseDocument(zeroCountsRender.body);
	const byId = (/** @type {any} */ doc, /** @type {string} */ id) =>
		findDomElements(doc, (el) => el.attribs?.id === id)[0] ?? null;

	// Verify required DOM IDs across immediate and scheduled composers
	for (const expectedId of [
		'immediate-email-subject',
		'immediate-email-body',
		'email-card-rem-1',
		'email-type-rem-1',
		'email-ai-prompt-rem-1',
		'email-timing-hours-rem-1',
		'email-timing-direction-rem-1',
		'email-confirm-rem-1',
		'email-subject-rem-1',
		'email-body-rem-1',
		'email-preview-rem-1',
		'email-card-now-2',
		'email-timing-hours-now-2',
		'email-timing-direction-now-2',
		'email-subject-now-2',
		'email-body-now-2'
	]) {
		assert.ok(byId(zeroDoc, expectedId), `expected #${expectedId} in SSR output`);
	}
	assert.equal(
		byId(zeroDoc, 'immediate-email-ai-prompt'),
		null,
		'closed immediate AI drawer stays hidden'
	);
	assert.equal(byId(zeroDoc, 'email-ai-prompt-now-2'), null, 'closed scheduled AI drawer hidden');
	assert.equal(byId(zeroDoc, 'email-preview-now-2'), null, 'empty scheduled body omits preview id');

	// Verify placeholders and rendered subject preview
	assert.equal(
		byId(zeroDoc, 'immediate-email-subject').attribs.placeholder,
		'Urgent update for Desert Dawn Ride'
	);
	assert.equal(
		byId(zeroDoc, 'email-subject-rem-1').attribs.placeholder,
		'Reminder: Desert Dawn Ride starts soon'
	);
	assert.match(zeroCountsRender.body, /Reminder for Desert Dawn Ride/);

	const findButtonsByText = (/** @type {any} */ root, /** @type {string} */ label) =>
		findDomElements(
			root,
			(el) => el.name === 'button' && getDomText(el).replace(/\s+/g, ' ').trim() === label
		);

	// Verify merge-tag drawers render in immediate + each scheduled card (3 composers total)
	for (const tag of mergeTagsModule.VOLUNTEER_MERGE_TAGS) {
		assert.equal(
			findButtonsByText(zeroDoc, tag.label).length,
			3,
			`expected 3 merge-tag insert chips for "${tag.label}"`
		);
		const toggleButtons = findDomElements(
			zeroDoc,
			(el) =>
				el.name === 'button' && el.attribs?.['aria-label'] === `Toggle preview for ${tag.label}`
		);
		assert.equal(
			toggleButtons.length,
			3,
			`expected 3 merge-tag preview toggles for "${tag.label}"`
		);
		for (const btn of toggleButtons) {
			assert.equal(btn.attribs['aria-expanded'], 'false');
		}
	}

	// Verify preview order: immediate renders Body preview BEFORE Merge tags; scheduled renders Merge tags BEFORE Body preview
	const immediateSectionStart = zeroCountsRender.body.indexOf('id="immediate-email-body"');
	const scheduledSectionStart = zeroCountsRender.body.indexOf('id="email-card-rem-1"');
	const scheduledSecondStart = zeroCountsRender.body.indexOf('id="email-card-now-2"');
	assert.ok(immediateSectionStart > 0 && scheduledSectionStart > immediateSectionStart);

	const immediateBodySlice = zeroCountsRender.body.slice(
		immediateSectionStart,
		scheduledSectionStart
	);
	assert.ok(
		immediateBodySlice.indexOf('Body preview') < immediateBodySlice.indexOf('Merge tags'),
		'expected Immediate composer to render Body preview before Merge tags'
	);

	const scheduledFirstSlice = zeroCountsRender.body.slice(
		scheduledSectionStart,
		scheduledSecondStart
	);
	assert.ok(
		scheduledFirstSlice.indexOf('Merge tags') < scheduledFirstSlice.indexOf('Body preview'),
		'expected Scheduled composer to render Merge tags before Body preview'
	);
	assert.ok(
		scheduledFirstSlice.indexOf('Merge tags') <
			scheduledFirstSlice.indexOf('id="email-preview-rem-1"')
	);

	// Verify email preview containment and non-interactive link attributes
	const remPreviewEl = byId(zeroDoc, 'email-preview-rem-1');
	assert.ok(remPreviewEl, 'expected #email-preview-rem-1 element');
	assert.match(remPreviewEl.attribs.class ?? '', /\bkeep-radius\b/);
	assert.match(remPreviewEl.attribs.class ?? '', /\boverflow-x-auto\b/);
	assert.match(remPreviewEl.attribs.class ?? '', /\bmax-w-full\b/);
	assert.match(remPreviewEl.attribs.class ?? '', /\bmin-w-0\b/);
	const remPreviewInertWrappers = findDomElements(
		remPreviewEl,
		(el) => el.name === 'div' && /\bpointer-events-none\b/.test(el.attribs?.class ?? '')
	);
	assert.ok(
		remPreviewInertWrappers.length >= 1,
		'expected inner pointer-events-none wrapper inside #email-preview-rem-1'
	);
	const remPreviewLinks = findDomElements(remPreviewEl, (el) => el.name === 'a');
	assert.ok(
		remPreviewLinks.length >= 2,
		'expected Confirm and Cancel preview links inside #email-preview-rem-1'
	);
	for (const link of remPreviewLinks) {
		assert.equal(
			link.attribs?.tabindex,
			'-1',
			'expected preview links to suppress Tab focus with tabindex="-1"'
		);
	}

	// Verify disabled states and hints when approved=0, checkedIn=0
	const zeroSendNowButtons = findButtonsByText(zeroDoc, 'Send email now');
	assert.equal(zeroSendNowButtons.length, 2, 'immediate + now-timing scheduled Send email now');
	for (const btn of zeroSendNowButtons) {
		assert.ok('disabled' in btn.attribs, 'expected Send email now button to be disabled');
	}
	const zeroSendImmediatelyButtons = findButtonsByText(zeroDoc, 'Send immediately');
	assert.equal(zeroSendImmediatelyButtons.length, 1);
	assert.ok('disabled' in zeroSendImmediatelyButtons[0].attribs);
	assert.match(zeroCountsRender.body, /No volunteers match the selected statuses\./);
	assert.match(zeroCountsRender.body, /No approved volunteers are ready yet\./);
	assert.match(scheduledFirstSlice, /Scheduled 24 hrs before/);
	assert.match(scheduledFirstSlice, /Sending now will override the scheduled delivery\./);
	const scheduledSecondSlice = zeroCountsRender.body.slice(scheduledSecondStart);
	assert.equal(
		byId(zeroDoc, 'email-timing-hours-now-2')?.attribs?.value,
		'0',
		'expected zero-offset email to keep hours input mounted with value 0'
	);
	assert.match(
		scheduledSecondSlice,
		/Not scheduled/,
		'expected zero-offset email card header to show Not scheduled'
	);
	assert.doesNotMatch(
		scheduledSecondSlice,
		/Scheduled 0 hrs/,
		'expected zero-offset email card header not to show Scheduled 0 hrs'
	);
	assert.match(
		scheduledSecondSlice,
		/This email won&#39;t send automatically\.|This email won't send automatically\./,
		'expected zero-offset email to keep non-automatic helper text'
	);
	assert.doesNotMatch(scheduledSecondSlice, /Sending now will override the scheduled delivery\./);

	// 2. Checked-in only (approved=0, checkedIn=2): default immediate ['approved'] stays disabled while scheduled enables
	const checkedInOnlyRender = render(CommunicationsStep, {
		props: {
			...baseProps,
			volunteerCounts: { approved: 0, checkedIn: 2, pending: 0, waitlisted: 0, declined: 0 }
		}
	});
	const checkedInDoc = parseDocument(checkedInOnlyRender.body);
	const checkedInSendNowButtons = findButtonsByText(checkedInDoc, 'Send email now');
	assert.equal(checkedInSendNowButtons.length, 2);
	assert.ok(
		'disabled' in checkedInSendNowButtons[0].attribs,
		'immediate send remains disabled when default targetStatuses=["approved"] has 0 matches'
	);
	assert.equal(
		'disabled' in checkedInSendNowButtons[1].attribs,
		false,
		'scheduled now-mode send enables when checkedIn > 0'
	);
	assert.equal(
		'disabled' in findButtonsByText(checkedInDoc, 'Send immediately')[0].attribs,
		false,
		'scheduled offset send enables when checkedIn > 0'
	);

	// 3. Approved volunteers present (approved=3): both immediate and scheduled send buttons enable
	const approvedRender = render(CommunicationsStep, {
		props: {
			...baseProps,
			volunteerCounts: { approved: 3, checkedIn: 0, pending: 0, waitlisted: 0, declined: 0 }
		}
	});
	const approvedDoc = parseDocument(approvedRender.body);
	for (const btn of [
		...findButtonsByText(approvedDoc, 'Send email now'),
		...findButtonsByText(approvedDoc, 'Send immediately')
	]) {
		assert.equal('disabled' in btn.attribs, false, 'expected all send buttons enabled');
	}
	assert.match(approvedRender.body, /Target:\s*3\s*recipients/);

	// 4. Inactive-email filtering (isActive: false and is_active: false) & Sent History rendering
	const inactiveAndHistoryRender = render(CommunicationsStep, {
		props: {
			...baseProps,
			volunteerCounts: { approved: 2, checkedIn: 0, pending: 0, waitlisted: 0, declined: 0 },
			eventEmails: [
				...baseProps.eventEmails,
				{
					id: 'inactive-camel',
					emailType: 'custom',
					isActive: false,
					sendOffsetMinutes: 0,
					subject: 'Inactive camelCase draft',
					body: 'Should never appear in Scheduled Emails'
				},
				{
					id: 'inactive-snake',
					emailType: 'custom',
					is_active: false,
					sendOffsetMinutes: 0,
					subject: 'Inactive snake_case draft',
					body: 'Should never appear in Scheduled Emails'
				},
				{
					id: 'sent-broadcast-1',
					emailType: 'custom',
					is_active: false,
					last_sent_at: '2026-12-02T14:30:00.000Z',
					subject: 'Day-of staging tent update',
					body: 'Meet at the North Promenade tent.'
				}
			]
		}
	});
	const inactiveDoc = parseDocument(inactiveAndHistoryRender.body);
	assert.ok(byId(inactiveDoc, 'email-card-rem-1'));
	assert.ok(byId(inactiveDoc, 'email-card-now-2'));
	assert.equal(
		byId(inactiveDoc, 'email-card-inactive-camel'),
		null,
		'isActive: false email must be excluded from Scheduled Emails'
	);
	assert.equal(
		byId(inactiveDoc, 'email-card-inactive-snake'),
		null,
		'is_active: false email must be excluded from Scheduled Emails'
	);
	assert.equal(
		byId(inactiveDoc, 'email-card-sent-broadcast-1'),
		null,
		'sent inactive broadcast must not render as a Scheduled Email card'
	);
	assert.match(inactiveAndHistoryRender.body, /Sent History/);
	assert.match(inactiveAndHistoryRender.body, /Day-of staging tent update/);

	// 5. VolunteerEventForm caller contract (scheduled-only, no AI composer, no immediate send footers)
	const eventFormRender = render(CommunicationsStep, {
		props: {
			...baseProps,
			showSectionHeaders: false,
			showHostNotifications: false,
			showSentHistory: false,
			showImmediateEmailOption: false,
			showAiComposer: false
		}
	});
	const eventFormDoc = parseDocument(eventFormRender.body);
	assert.equal(byId(eventFormDoc, 'immediate-email-subject'), null);
	assert.equal(byId(eventFormDoc, 'immediate-email-body'), null);
	assert.equal(byId(eventFormDoc, 'email-ai-prompt-rem-1'), null);
	assert.ok(byId(eventFormDoc, 'email-subject-rem-1'));
	assert.ok(byId(eventFormDoc, 'email-body-rem-1'));
	assert.ok(byId(eventFormDoc, 'email-preview-rem-1'));
	assert.equal(findButtonsByText(eventFormDoc, 'Compose with AI').length, 0);
	assert.equal(findButtonsByText(eventFormDoc, 'Close composer').length, 0);
	assert.equal(findButtonsByText(eventFormDoc, 'Send email now').length, 0);
	assert.equal(findButtonsByText(eventFormDoc, 'Send immediately').length, 0);
	assert.equal(findButtonsByText(eventFormDoc, 'Add scheduled email').length, 1);
});

test('VolunteerEventForm.svelte renders matching status copy in #volunteer-form-status-note and #volunteer-form-action-bar across create and edit states', async () => {
	const { default: VolunteerEventForm } =
		await import('../components/volunteer/VolunteerEventForm.svelte');

	const baseEventDetails = {
		title: '',
		slug: '',
		summary: '',
		description: '',
		eventTypeSlug: 'ride',
		hostGroupId: '',
		status: 'draft',
		maxVolunteers: '',
		requireSignupApproval: false,
		waitlistEnabled: true,
		eventStart: '',
		eventEnd: '',
		timezone: 'America/Phoenix',
		locationName: '',
		locationAddress: '',
		latitude: '',
		longitude: '',
		contactEmail: '',
		contactPhone: ''
	};

	const normalizeText = (/** @type {any} */ node) => getDomText(node).replace(/\s+/g, ' ').trim();

	const extractStatusTexts = (/** @type {Record<string, any>} */ props) => {
		const rendered = render(VolunteerEventForm, {
			props: {
				eventDetails: baseEventDetails,
				eventTypeOptions: [{ value: 'ride', label: 'Ride' }],
				statusOptions: [
					{ value: 'draft', label: 'Draft' },
					{ value: 'published', label: 'Published' }
				],
				timezoneOptions: ['America/Phoenix'],
				opportunityTypeOptions: [{ value: 'coordination', label: 'Coordination' }],
				fieldTypeOptions: [{ value: 'text', label: 'Short text' }],
				emailTypeOptions: ['reminder'],
				...props
			}
		});
		const doc = parseDocument(rendered.body);
		const statusNote = findDomElements(
			doc,
			(el) => el.attribs?.id === 'volunteer-form-status-note'
		)[0];
		const actionBar = findDomElements(
			doc,
			(el) => el.attribs?.id === 'volunteer-form-action-bar'
		)[0];
		assert.ok(statusNote, 'expected #volunteer-form-status-note');
		assert.ok(actionBar, 'expected #volunteer-form-action-bar');
		assert.match(statusNote.attribs?.class ?? '', /\bsm:hidden\b/);
		assert.match(actionBar.attribs?.class ?? '', /\bsticky\b/);

		const desktopStatusWrapper = findDomElements(
			actionBar,
			(el) =>
				el.name === 'div' &&
				/\bhidden\b/.test(el.attribs?.class ?? '') &&
				/\bsm:block\b/.test(el.attribs?.class ?? '')
		)[0];
		assert.ok(
			desktopStatusWrapper,
			'expected desktop status wrapper inside #volunteer-form-action-bar'
		);

		const mobileText = normalizeText(statusNote);
		const desktopText = normalizeText(desktopStatusWrapper);
		assert.equal(mobileText, desktopText, 'expected mobile and desktop status text to match');
		return mobileText;
	};

	const incompleteCreate = extractStatusTexts({
		mode: 'create',
		eventDetails: baseEventDetails
	});
	assert.match(incompleteCreate, /Complete required fields to publish/);
	assert.match(incompleteCreate, /Enter an event title and start date\/time/);

	const readyCreate = extractStatusTexts({
		mode: 'create',
		eventDetails: {
			...baseEventDetails,
			title: 'Canal Cleanup',
			eventStart: '2026-12-12T09:00'
		}
	});
	assert.match(readyCreate, /Ready to publish/);
	assert.match(readyCreate, /Publish immediately or save a draft/);

	const cleanEdit = extractStatusTexts({
		mode: 'edit',
		persistedStatus: 'published',
		isDirty: false,
		saving: false,
		eventDetails: {
			...baseEventDetails,
			title: 'Canal Cleanup',
			status: 'draft',
			eventStart: '2026-12-12T09:00'
		}
	});
	assert.match(cleanEdit, /All changes saved/);
	assert.match(cleanEdit, /Current status: published/);
	assert.match(cleanEdit, /Pending status change to draft/);

	const dirtyEdit = extractStatusTexts({
		mode: 'edit',
		persistedStatus: 'draft',
		isDirty: true,
		saving: false,
		eventDetails: {
			...baseEventDetails,
			title: 'Canal Cleanup',
			status: 'draft',
			eventStart: '2026-12-12T09:00'
		}
	});
	assert.match(dirtyEdit, /Unsaved changes — save explicitly when ready/);

	for (const [saveIntent, persistedStatus, expectedCopy] of [
		['draft', 'draft', /Saving draft…/],
		['unpublish', 'published', /Unpublishing event…/],
		['publish', 'draft', /Publishing event…/],
		['save', 'published', /Saving changes…/]
	]) {
		const savingText = extractStatusTexts({
			mode: 'edit',
			persistedStatus,
			saving: true,
			saveIntent,
			eventDetails: {
				...baseEventDetails,
				title: 'Canal Cleanup',
				status: persistedStatus,
				eventStart: '2026-12-12T09:00'
			}
		});
		assert.match(savingText, /** @type {RegExp} */ (expectedCopy));
	}
});

test('saveVolunteerEventGraph cleans up committed child rows over /api/v1 when removed after lost POST and failed recovery GET', async () => {
	const { createPersistedSnapshot } = await import('../volunteer/reconcile.js');
	const { createDraftOpportunity, createDraftShift } =
		await import('../components/volunteer/ai-draft.js');

	const opportunitiesDb = new Map();
	const shiftsDb = new Map();

	const eventDetails = {
		title: 'Harbor Cleanup',
		slug: 'harbor-cleanup',
		eventTypeSlug: 'cleanup',
		status: 'draft',
		eventStart: '2026-12-19T08:00',
		eventEnd: '2026-12-19T12:00',
		timezone: 'UTC'
	};

	const roleKeep = createDraftOpportunity(eventDetails, [{ value: 'cleanup', label: 'Cleanup' }], {
		title: 'Dock Crew',
		shifts: [
			createDraftShift(eventDetails, {
				startsAt: '2026-12-19T08:00',
				endsAt: '2026-12-19T10:00',
				capacity: '5'
			}),
			createDraftShift(eventDetails, {
				startsAt: '2026-12-19T10:00',
				endsAt: '2026-12-19T12:00',
				capacity: '5'
			})
		]
	});
	const orphanCandidateShiftId = roleKeep.shifts[1].id;

	let offline = false;
	let droppedShiftResponseOnce = false;

	const mockFetch = async (url, init = {}) => {
		const method = (init.method || 'GET').toUpperCase();
		const parsedUrl = new URL(url, 'https://3fp.org');
		const parts = parsedUrl.pathname.replace(/^\/api\/v1\//, '').split('/');
		const table = parts[0];
		const recordId = parts[1] || '';
		const body = init.body ? JSON.parse(String(init.body)) : null;

		if (offline) {
			throw new TypeError('Failed to fetch');
		}

		if (table === 'volunteer-events' && method === 'PUT') {
			return Response.json({ data: { id: recordId, ...body } });
		}
		if (table === 'volunteer-opportunities') {
			if (method === 'GET' && recordId) {
				return Response.json({ data: opportunitiesDb.get(recordId) ?? null });
			}
			if (method === 'GET') {
				return Response.json({ data: Array.from(opportunitiesDb.values()) });
			}
			if (method === 'POST') {
				const row = { id: body.id, ...body };
				opportunitiesDb.set(row.id, row);
				return Response.json({ data: row }, { status: 201 });
			}
			if (method === 'PUT') {
				const row = { ...opportunitiesDb.get(recordId), ...body, id: recordId };
				opportunitiesDb.set(recordId, row);
				return Response.json({ data: row });
			}
			if (method === 'DELETE') {
				opportunitiesDb.delete(recordId);
				return Response.json({ deleted: [{ id: recordId }] });
			}
		}
		if (table === 'volunteer-opportunity-shifts') {
			if (method === 'GET' && recordId) {
				return Response.json({ data: shiftsDb.get(recordId) ?? null });
			}
			if (method === 'GET') {
				return Response.json({ data: Array.from(shiftsDb.values()) });
			}
			if (method === 'POST') {
				const row = { id: body.id, ...body };
				shiftsDb.set(row.id, row);
				if (!droppedShiftResponseOnce && row.id === orphanCandidateShiftId) {
					droppedShiftResponseOnce = true;
					offline = true;
					throw new TypeError('NetworkError when attempting to fetch resource.');
				}
				return Response.json({ data: row }, { status: 201 });
			}
			if (method === 'PUT') {
				const row = { ...shiftsDb.get(recordId), ...body, id: recordId };
				shiftsDb.set(recordId, row);
				return Response.json({ data: row });
			}
			if (method === 'DELETE') {
				shiftsDb.delete(recordId);
				return Response.json({ deleted: [{ id: recordId }] });
			}
		}
		if (table === 'volunteer-custom-questions' || table === 'volunteer-event-emails') {
			return Response.json({ data: recordId ? null : [] });
		}
		throw new Error(`Unexpected request: ${method} ${url}`);
	};

	let snapshot = createPersistedSnapshot();
	let opportunities = structuredClone([roleKeep]);

	await assert.rejects(
		() =>
			volunteersModule.saveVolunteerEventGraph({
				eventId: 'evt-harbor-1',
				eventDetails,
				currentStatus: 'draft',
				targetStatus: 'draft',
				opportunities,
				customQuestions: [],
				eventEmails: [],
				persistedSnapshot: snapshot,
				onCheckpoint(cp) {
					opportunities = cp.opportunities;
					snapshot = cp.persistedSnapshot;
				},
				apiOptions: { fetch: mockFetch }
			}),
		/NetworkError/
	);

	assert.equal(shiftsDb.has(orphanCandidateShiftId), true, 'Second shift committed before drop');

	// Organizer removes second shift before retrying once connectivity returns
	offline = false;
	opportunities = [
		{
			...opportunities[0],
			shifts: opportunities[0].shifts.filter((s) => s.id !== orphanCandidateShiftId)
		}
	];

	const saved = await volunteersModule.saveVolunteerEventGraph({
		eventId: 'evt-harbor-1',
		eventDetails,
		currentStatus: 'draft',
		targetStatus: 'published',
		opportunities,
		customQuestions: [],
		eventEmails: [],
		persistedSnapshot: snapshot,
		apiOptions: { fetch: mockFetch }
	});

	assert.equal(shiftsDb.has(orphanCandidateShiftId), false, 'Orphaned shift deleted on retry');
	assert.deepEqual(Array.from(shiftsDb.keys()), [roleKeep.shifts[0].id]);
	assert.deepEqual(Array.from(opportunitiesDb.keys()), [roleKeep.id]);
	assert.equal(saved.opportunities.length, 1);
	assert.equal(saved.opportunities[0].shifts.length, 1);
});
