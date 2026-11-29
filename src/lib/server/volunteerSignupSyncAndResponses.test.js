import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { escapeHtml, renderMarkdown } from '../markdown.js';
import {
	buildVolunteerQuestionCsvCells,
	buildVolunteerQuestionCsvColumns,
	decodeHtmlEntities,
	formatCsvCell,
	formatVolunteerResponseValue,
	plainTextFromHtml,
	resolveVolunteerResponseEntries,
	sortCustomQuestions
} from '../volunteer/responses.js';
import {
	buildEmailContent,
	createVolunteerHostNotificationsHandler,
	loadEventSignupResponseEntries
} from './volunteerHostNotifications.js';
import * as hostNotificationsRoute from '../../routes/api/v1/volunteer-host-notifications/+server.js';

let clientIpOctet = 10;
function nextIp() {
	clientIpOctet += 1;
	return `198.51.100.${clientIpOctet}`;
}

test('decodeHtmlEntities and plainTextFromHtml decode apostrophes, quotes, and symbols without weakening escapeHtml', () => {
	assert.equal(
		escapeHtml(`Rider's "check" <script>&`),
		'Rider&#39;s &quot;check&quot; &lt;script&gt;&amp;'
	);

	assert.equal(
		decodeHtmlEntities(
			'Rider&#39;s &amp; organizer&#x27;s &#8217; &quot;gear&quot; &nbsp;&mdash; ok'
		),
		'Rider\'s & organizer\'s ’ "gear"  — ok'
	);

	// Single-pass decoding must not double-decode escaped entity literals
	assert.equal(decodeHtmlEntities('&amp;#39; &amp;quot;'), '&#39; &quot;');

	// Markdown rendered HTML -> plainTextFromHtml strips tags first, then decodes entities
	const rendered = renderMarkdown(
		`Welcome to **Tour de Tempe**! Bring your rider's ID, "water bottle", & check in < 15 min early.`
	);
	assert.match(rendered, /&#39;/);
	assert.match(rendered, /&quot;/);

	const preview = plainTextFromHtml(rendered);
	assert.equal(
		preview,
		`Welcome to Tour de Tempe! Bring your rider's ID, "water bottle", & check in < 15 min early.`
	);
	assert.doesNotMatch(preview, /&#39;|&quot;|&amp;|&lt;/);

	// Truncating plain text never slices mid-entity (at 220 chars, raw HTML would slice inside &#39;)
	const longRendered = renderMarkdown(`${'A'.repeat(212)} rider's hydration station`);
	const plain = plainTextFromHtml(longRendered);
	const truncated = plain.length > 220 ? `${plain.slice(0, 220).trim()}…` : plain;
	assert.doesNotMatch(truncated, /&#\d*$/);
	assert.match(truncated, /rider's/);
});

test('formatVolunteerResponseValue and resolveVolunteerResponseEntries format all custom question field types cleanly', () => {
	const questions = [
		{
			id: 'q-shirt',
			label: 'T-Shirt Size',
			field_type: 'select',
			position: 2,
			opportunity_id: null
		},
		{
			id: 'q-certs',
			label: 'Certifications',
			field_type: 'multiselect',
			position: 1,
			opportunity_id: 'opp-med'
		},
		{
			id: 'q-waiver',
			label: 'Agree to safety briefing',
			field_type: 'checkbox',
			position: 3,
			opportunity_id: null
		},
		{
			id: 'q-bikes',
			label: 'Racks brought',
			field_type: 'number',
			position: 4,
			opportunity_id: 'opp-valet'
		}
	];

	const ordered = sortCustomQuestions(questions);
	assert.deepEqual(
		ordered.map((q) => q.id),
		['q-certs', 'q-shirt', 'q-waiver', 'q-bikes']
	);

	assert.equal(
		formatVolunteerResponseValue({ response: '["CPR","First Aid"]' }, questions[1]),
		'CPR, First Aid'
	);
	assert.equal(formatVolunteerResponseValue({ response: true }, questions[2]), 'Yes');
	assert.equal(formatVolunteerResponseValue({ response: false }, questions[2]), 'No');
	assert.equal(formatVolunteerResponseValue({ response: 0 }, questions[3]), '0');
	assert.equal(formatVolunteerResponseValue({ response: '   ' }, questions[0]), '');

	// Deduplicates identical event-wide answers across multiple role signups and prefixes role titles when requested
	const responses = [
		{ id: 'r1', signup_id: 's1', question_id: 'q-shirt', response: 'Large' },
		{ id: 'r2', signup_id: 's2', question_id: 'q-shirt', response: 'Large' },
		{ id: 'r3', signup_id: 's1', question_id: 'q-certs', response: ['CPR', 'First Aid'] },
		{ id: 'r4', signup_id: 's2', question_id: 'q-waiver', response: true },
		{ id: 'r5', signup_id: 's2', question_id: 'q-bikes', response: '' },
		{ id: 'r6', signup_id: 's2', question_id: 'q-deleted', response: 'Legacy note' }
	];

	const entries = resolveVolunteerResponseEntries(responses, questions, {
		opportunityTitlesById: {
			'opp-med': 'First Aid Tent',
			'opp-valet': 'Bike Valet'
		},
		prefixOpportunityTitle: true
	});

	assert.deepEqual(
		entries.map((entry) => ({ label: entry.label, value: entry.value })),
		[
			{ label: 'First Aid Tent — Certifications', value: 'CPR, First Aid' },
			{ label: 'T-Shirt Size', value: 'Large' },
			{ label: 'Agree to safety briefing', value: 'Yes' },
			{ label: 'Response', value: 'Legacy note' }
		]
	);
});

test('CSV question column and cell builders escape quotes, commas, and hash symbols safely', () => {
	const questions = [
		{ id: 'q2', label: 'Dietary, Allergies & "Notes"', field_type: 'textarea', position: 2 },
		{ id: 'q1', label: 'Radio Channel #', field_type: 'text', position: 1 }
	];

	const { questions: ordered, headers } = buildVolunteerQuestionCsvColumns(questions);
	assert.deepEqual(headers, ['"Radio Channel #"', '"Dietary, Allergies & ""Notes"""']);

	const cells = buildVolunteerQuestionCsvCells(
		[
			{
				question_id: 'q1',
				response: 'Channel #3'
			},
			{
				question_id: 'q2',
				response: 'Peanut-free, "vegan"'
			}
		],
		ordered
	);

	assert.deepEqual(cells, ['"Channel #3"', '"Peanut-free, ""vegan"""']);
	assert.equal(formatCsvCell(null), '""');
});

test('volunteer-host-notifications POST loads custom questions and responses for register emails and omits them for cancel emails', async () => {
	assert.equal(typeof hostNotificationsRoute.POST, 'function');

	const sentEmails = [];
	const fetchedResources = [];

	const handler = createVolunteerHostNotificationsHandler({
		async resolveVerifiedSession() {
			return {
				user: { id: 'vol-user-1', email: 'maya@example.org' }
			};
		},
		getConfiguredPublicOrigin() {
			return 'https://3fp.org';
		},
		async loadAssignmentContext(_fetch, assignmentId) {
			if (String(assignmentId) === 'assign-1') {
				return {
					assignment: { id: 'assign-1', status: 'approved', cancelled_at: null },
					signup: {
						id: 'signup-101',
						volunteer_user_id: 'vol-user-1',
						volunteer_name: 'Maya Lin',
						volunteer_email: 'maya@example.org',
						volunteer_phone: '480-555-0144'
					},
					shift: {
						id: 'shift-1',
						starts_at: '2026-11-15T15:00:00Z',
						ends_at: '2026-11-15T18:00:00Z',
						timezone: 'America/Phoenix'
					},
					opportunity: { id: 'opp-1', title: 'Course Marshal' },
					event: {
						id: 'event-9',
						slug: 'tempe-fall-ride',
						title: 'Tempe Fall Ride',
						host_user_id: 'host-1',
						register_notifications: true,
						cancel_notifications: true,
						contact_email: 'organizer@example.org'
					}
				};
			}
			if (String(assignmentId) === 'assign-2') {
				return {
					assignment: { id: 'assign-2', status: 'pending', cancelled_at: null },
					signup: {
						id: 'signup-102',
						volunteer_user_id: 'vol-user-1',
						volunteer_name: 'Maya Lin',
						volunteer_email: 'maya@example.org',
						volunteer_phone: '480-555-0144'
					},
					shift: {
						id: 'shift-2',
						starts_at: '2026-11-15T18:00:00Z',
						ends_at: '2026-11-15T20:00:00Z',
						timezone: 'America/Phoenix'
					},
					opportunity: { id: 'opp-2', title: 'First Aid Tent' },
					event: {
						id: 'event-9',
						slug: 'tempe-fall-ride',
						title: 'Tempe Fall Ride',
						host_user_id: 'host-1',
						register_notifications: true,
						cancel_notifications: true,
						contact_email: 'organizer@example.org'
					}
				};
			}
			if (String(assignmentId) === 'assign-cancel') {
				return {
					assignment: {
						id: 'assign-cancel',
						status: 'cancelled',
						cancelled_at: '2026-11-10T12:00:00Z'
					},
					signup: {
						id: 'signup-101',
						volunteer_user_id: 'vol-user-1',
						volunteer_name: 'Maya Lin',
						volunteer_email: 'maya@example.org',
						volunteer_phone: '480-555-0144'
					},
					shift: {
						id: 'shift-1',
						starts_at: '2026-11-15T15:00:00Z',
						ends_at: '2026-11-15T18:00:00Z',
						timezone: 'America/Phoenix'
					},
					opportunity: { id: 'opp-1', title: 'Course Marshal' },
					event: {
						id: 'event-9',
						slug: 'tempe-fall-ride',
						title: 'Tempe Fall Ride',
						host_user_id: 'host-1',
						register_notifications: true,
						cancel_notifications: true
					}
				};
			}
			return null;
		},
		async fetchSingle(_fetch, resource) {
			fetchedResources.push(`single:${resource}`);
			if (resource === 'profiles') {
				return { user_id: 'host-1', email: 'host@example.org', full_name: 'Event Host' };
			}
			return null;
		},
		async fetchList(_fetch, resource, options) {
			fetchedResources.push(`list:${resource}:${JSON.stringify(options?.params ?? {})}`);
			if (resource === 'v-volunteer-event-hosts-with-profiles') {
				return [];
			}
			if (resource === 'volunteer-custom-questions') {
				return [
					{
						id: 'q-shirt',
						label: 'T-Shirt Size',
						field_type: 'select',
						position: 1,
						opportunity_id: null
					},
					{
						id: 'q-cert',
						label: 'Medical Cert <Level>',
						field_type: 'multiselect',
						position: 2,
						opportunity_id: 'opp-2'
					}
				];
			}
			if (resource === 'volunteer-signup-responses') {
				return [
					{ id: 'resp-1', signup_id: 'signup-101', question_id: 'q-shirt', response: 'Medium' },
					{ id: 'resp-2', signup_id: 'signup-102', question_id: 'q-shirt', response: 'Medium' },
					{
						id: 'resp-3',
						signup_id: 'signup-102',
						question_id: 'q-cert',
						response: ['EMT', 'CPR <script>alert(1)</script>']
					}
				];
			}
			return [];
		},
		async sendEmail(payload) {
			sentEmails.push(payload);
		}
	});

	const registerRes = await handler({
		request: new Request('https://3fp.org/api/v1/volunteer-host-notifications', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				type: 'register',
				assignment_ids: ['assign-1', 'assign-2']
			})
		}),
		cookies: { get: () => null },
		fetch: async () => new Response('{}'),
		getClientAddress: () => nextIp()
	});

	assert.equal(registerRes.status, 200);
	assert.deepEqual(await registerRes.json(), {
		success: true,
		recipients: 1,
		failedEvents: 0,
		errors: []
	});
	assert.equal(sentEmails.length, 1);

	const registerMail = sentEmails[0];
	assert.deepEqual(registerMail.to, ['host@example.org']);
	assert.equal(registerMail.subject, 'New volunteer signup: Tempe Fall Ride');
	assert.match(registerMail.text, /Signup responses:\n- T-Shirt Size: Medium/);
	assert.match(
		registerMail.text,
		/- First Aid Tent — Medical Cert <Level>: EMT, CPR <script>alert\(1\)<\/script>/
	);
	assert.match(registerMail.html, /<p><strong>Signup responses<\/strong><br \/>/);
	assert.match(registerMail.html, /<strong>T-Shirt Size:<\/strong> Medium/);
	assert.match(
		registerMail.html,
		/<strong>First Aid Tent — Medical Cert &lt;Level&gt;:<\/strong> EMT, CPR &lt;script&gt;alert\(1\)&lt;\/script&gt;/
	);
	assert.doesNotMatch(registerMail.html, /<script>/i);

	// Cancel notification must NOT query responses or render Signup responses
	fetchedResources.length = 0;
	const cancelRes = await handler({
		request: new Request('https://3fp.org/api/v1/volunteer-host-notifications', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				type: 'cancel',
				assignment_id: 'assign-cancel'
			})
		}),
		cookies: { get: () => null },
		fetch: async () => new Response('{}'),
		getClientAddress: () => nextIp()
	});

	assert.equal(cancelRes.status, 200);
	assert.equal(sentEmails.length, 2);
	assert.equal(
		fetchedResources.some((entry) => entry.includes('volunteer-signup-responses')),
		false
	);
	assert.doesNotMatch(sentEmails[1].text, /Signup responses:/);
	assert.doesNotMatch(sentEmails[1].html, /Signup responses/);
});

test('loadEventSignupResponseEntries and buildEmailContent handle empty responses gracefully', async () => {
	const emptyEntries = await loadEventSignupResponseEntries(
		async () => new Response('[]'),
		'event-1',
		[{ signup: { id: 'signup-1' }, opportunity: { id: 'opp-1', title: 'Setup' } }],
		{
			async fetchList() {
				return [];
			}
		}
	);
	assert.deepEqual(emptyEntries, []);

	const email = buildEmailContent({
		type: 'register',
		eventRecord: { title: 'Morning Cleanup', slug: 'morning-cleanup' },
		contexts: [
			{
				signup: {
					volunteer_name: 'Alex Rivera',
					volunteer_email: 'alex@example.org'
				},
				opportunity: { title: 'Setup' },
				shift: {
					starts_at: '2026-11-15T14:00:00Z',
					ends_at: '2026-11-15T16:00:00Z',
					timezone: 'UTC'
				}
			}
		],
		responseEntries: [],
		origin: 'https://3fp.org'
	});
	assert.doesNotMatch(email.text, /Signup responses:/);
	assert.doesNotMatch(email.html, /Signup responses/);
});

test('volunteer event signup page enforces pre-flight validation, shift removal sync, response persistence before host notifications, and finished-event banner gating', () => {
	const volunteerPageSource = readFileSync(
		resolve('src/routes/volunteer/[slug]/+page.svelte'),
		'utf8'
	);

	// 1. Multi-role active shift preloading without gating preset on opportunitiesRaw?.length > 1
	assert.equal(
		volunteerPageSource.includes('opportunitiesRaw?.length > 1'),
		false,
		'initialShiftIds should not clear saved shifts on multi-opportunity events'
	);
	assert.match(
		volunteerPageSource,
		/const preset = \[\.\.\.\(opportunity\.defaultShiftIds \?\? \[\]\)\]/
	);

	// 2. Removal opportunities & actionable opportunities support unchecking all saved shifts
	assert.match(volunteerPageSource, /const removalOpportunities = \$derived/);
	assert.match(volunteerPageSource, /const actionableOpportunities = \$derived/);
	assert.match(volunteerPageSource, /Update my shifts/);

	// 3. Pre-flight validation runs before the sequential submission loop and resets loading in finally
	const bulkFnStart = volunteerPageSource.indexOf('async function handleBulkSignupSubmission()');
	const singleFnStart = volunteerPageSource.indexOf('async function handleSignupSubmission(');
	assert.ok(bulkFnStart > 0 && singleFnStart > bulkFnStart);
	const bulkBody = volunteerPageSource.slice(bulkFnStart, singleFnStart);

	const preflightIdx = bulkBody.indexOf('validateOpportunitiesBeforeSubmit(actionable)');
	const smsValidateIdx = bulkBody.indexOf('validateInlineSmsInput(');
	const networkLoopIdx = bulkBody.indexOf('for (const opportunity of actionable)');
	assert.ok(
		preflightIdx > 0 && smsValidateIdx > preflightIdx && networkLoopIdx > smsValidateIdx,
		'pre-flight question and SMS validation must run before any role network request'
	);
	assert.match(bulkBody, /finally\s*\{\s*resetRoleLoadingStates\(actionable\);/s);

	// 4. handleSignupSubmission deletes removed shifts and awaits syncSignupResponses before returning
	const singleFnEnd = volunteerPageSource.indexOf('async function handleCancelSignup(');
	const singleBody = volunteerPageSource.slice(singleFnStart, singleFnEnd);
	assert.match(singleBody, /await deleteVolunteerSignupShift\(row\.id\)/);
	assert.match(
		singleBody,
		/await syncSignupResponses\(signupRecord,\s*opportunity,\s*latestForm\)/
	);

	// Host notification runs in handleBulkSignupSubmission AFTER all handleSignupSubmission calls finish
	const notifyIdx = bulkBody.indexOf('notifyVolunteerHosts({');
	assert.ok(notifyIdx > networkLoopIdx);

	// 5. Unauthenticated #ready-volunteer-heading prompt is gated on !eventFinished && !isSponsorshipPreview
	assert.match(
		volunteerPageSource,
		/<!-- Instruction banner -->\s*\{#if !eventFinished && !isSponsorshipPreview\}[\s\S]*?href="#ready-volunteer-heading"/
	);

	// 6. Imports shared plainTextFromHtml with HTML entity decoding
	assert.match(
		volunteerPageSource,
		/import\s*\{\s*plainTextFromHtml\s*\}\s*from\s*'#lib\/volunteer\/responses'/
	);
});

test('organizer manage view passes customQuestions and renders Lane Lines Signup Responses in rows, roster cards, print view, and CSV export', () => {
	const managePageSource = readFileSync(
		resolve('src/routes/volunteer/[slug]/manage/+page.svelte'),
		'utf8'
	);
	const signupManagementSource = readFileSync(
		resolve('src/lib/components/volunteer/manage/SignupManagement.svelte'),
		'utf8'
	);
	const approvedRosterSource = readFileSync(
		resolve('src/lib/components/volunteer/manage/ApprovedRoster.svelte'),
		'utf8'
	);

	assert.match(managePageSource, /<SignupManagement[\s\S]*?\{customQuestions\}/);
	assert.match(managePageSource, /<ApprovedRoster[\s\S]*?\{customQuestions\}/);

	// SignupManagement expanded detail row renders Signup Responses with rectangular Lane Lines styling
	assert.match(signupManagementSource, /resolveVolunteerResponseEntries/);
	assert.match(signupManagementSource, /Signup Responses/);
	assert.match(signupManagementSource, /rounded-none border-l-4/);

	// ApprovedRoster renders Signup Responses on cards, printable table, and encodeURIComponent CSV export
	assert.match(approvedRosterSource, /resolveVolunteerResponseEntries/);
	assert.match(approvedRosterSource, /buildVolunteerQuestionCsvColumns/);
	assert.match(approvedRosterSource, /buildVolunteerQuestionCsvCells/);
	assert.match(approvedRosterSource, /Signup Responses/);
	assert.match(approvedRosterSource, /encodeURIComponent\(csvBody\)/);
	assert.match(approvedRosterSource, /<th>Responses<\/th>/);
});
