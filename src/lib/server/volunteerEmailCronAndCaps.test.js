import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {any} */
globalThis.__volunteerCronCapsHarness = {
	requestSupabase: null,
	serviceSupabase: null,
	sessionUser: null,
	envCronSecret: '',
	sesSend: async () => ({ MessageId: 'ses-test-msg' })
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalizedSpecifier = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = false;'
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const TURNSTILE_ENABLED = "false"; export const AWS_SES_REGION = "us-west-2"; export const AWS_SES_ACCESS_KEY_ID = "ses-unit-key"; export const AWS_SES_SECRET_ACCESS_KEY = "ses-unit-secret"; export const AWS_SES_FROM_ADDRESS = "noreply@3fp.org"; export const SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key"; export const CRON_SECRET = ""; export const VOLUNTEER_EMAIL_CRON_SECRET = ""; export const VERCEL_CRON_SECRET = "";'
			};
		}
		if (normalizedSpecifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const createRequestSupabaseClient = () => globalThis.__volunteerCronCapsHarness.requestSupabase; export const createServiceSupabaseClient = () => globalThis.__volunteerCronCapsHarness.serviceSupabase;'
			};
		}
		if (normalizedSpecifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const resolveVerifiedSession = async () => ({ accessToken: globalThis.__volunteerCronCapsHarness.sessionUser ? "verified-token" : null, user: globalThis.__volunteerCronCapsHarness.sessionUser, tokenPayload: { exp: Math.floor(Date.now() / 1000) + 3600 }, verified: Boolean(globalThis.__volunteerCronCapsHarness.sessionUser) });'
			};
		}
		if (specifier === '@aws-sdk/client-sesv2') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export class SendEmailCommand { constructor(input) { this.input = input; } } export class SESv2Client { constructor(config) { this.config = config; } async send(command) { return globalThis.__volunteerCronCapsHarness.sesSend(command); } }'
			};
		}
		if (
			!context.parentURL?.includes('/node_modules/') &&
			specifier.startsWith('#lib/') &&
			!path.extname(specifier)
		) {
			const baseTarget = path.join(repoRoot, 'src/lib', specifier.slice(5));
			const resolvedPath = fs.existsSync(`${baseTarget}.js`)
				? `${baseTarget}.js`
				: fs.existsSync(`${baseTarget}.ts`)
					? `${baseTarget}.ts`
					: `${baseTarget}.js`;
			return nextResolve(pathToFileURL(resolvedPath).href, context);
		}
		return nextResolve(specifier, context);
	}
});

const { buildShiftCalendarBlocks, createMergeContext, renderEmailBody, renderSubject } =
	await import('../volunteer/merge-tags.js');
const { buildVolunteerStatusUpdateEmail } = await import('../volunteer/email-templates.js');
const { deliverVolunteerBroadcastEmail } = await import('../volunteer/manage-utils.js');
const {
	filterCronEligibleAssignments,
	filterCronEligibleVolunteers,
	hasRecordedAttendanceFromCounts,
	hasRecordedEventAttendance,
	isThankYouEmailType,
	resolveScheduledEmailTargetStatuses,
	shouldIncludeShiftCalendarBlocks
} = await import('../volunteer/attendance-workflows.js');
const {
	POST: postEmailApi,
	_detectContentIssues,
	_validateRequestPayload
} = await import('../../routes/api/v1/email/+server.ts');
const {
	POST: postVolunteerEmailsCron,
	_computeScheduledTime,
	_filterDueTemplates
} = await import('../../routes/api/cron/volunteer-emails/+server.js');

const EVENT_ID = '00000000-0000-4000-8000-000000001001';
const TEMPLATE_REMINDER_ID = '00000000-0000-4000-8000-000000002001';
const TEMPLATE_THANK_YOU_ID = '00000000-0000-4000-8000-000000002002';
const TEMPLATE_FOLLOW_UP_ID = '00000000-0000-4000-8000-000000002003';
const SIGNUP_ALICE_ID = '00000000-0000-4000-8000-000000003001';
const SIGNUP_BOB_ID = '00000000-0000-4000-8000-000000003002';
const SIGNUP_CAROL_ID = '00000000-0000-4000-8000-000000003003';

function buildMultiShiftFixtures(shiftCount = 10) {
	const shifts = Array.from({ length: shiftCount }, (_, index) => {
		const startHour = 8 + index;
		return {
			id: `shift-${index + 1}`,
			starts_at: `2027-02-20T${String(startHour).padStart(2, '0')}:00:00Z`,
			ends_at: `2027-02-20T${String(startHour + 1).padStart(2, '0')}:00:00Z`,
			timezone: 'America/Phoenix',
			location_name: `Bike Valet Station ${index + 1}`,
			location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
			notes: `Arrive 10 minutes before shift ${index + 1}.`
		};
	});
	const opportunity = {
		id: 'opp-valet',
		title: 'Bike Valet',
		location_name: 'Tempe Beach Park',
		shifts
	};
	const assignments = shifts.map((shift, index) => ({
		id: `assign-${index + 1}`,
		shiftId: shift.id,
		status: 'approved'
	}));
	return { shifts, opportunity, assignments };
}

function createEmailApiSupabaseMock({
	eventId = EVENT_ID,
	contactEmail = 'host@example.org',
	signups = [{ id: SIGNUP_ALICE_ID, volunteer_email: 'alice@example.org' }],
	templateIds = [TEMPLATE_REMINDER_ID]
} = {}) {
	return {
		from(table) {
			const filters = [];
			const query = {
				select() {
					return query;
				},
				eq(col, val) {
					filters.push({ col, val });
					return query;
				},
				in() {
					return query;
				},
				limit() {
					return query;
				},
				maybeSingle: async () => {
					if (table === 'volunteer_events') {
						const idFilter = filters.find((f) => f.col === 'id')?.val;
						if (idFilter && idFilter !== eventId) return { data: null, error: null };
						return {
							data: {
								id: eventId,
								status: 'published',
								contact_email: contactEmail,
								host_user_id: null,
								host_group_id: null
							},
							error: null
						};
					}
					if (table === 'volunteer_event_emails') {
						const idFilter = filters.find((f) => f.col === 'id')?.val;
						return {
							data: templateIds.includes(idFilter) ? { id: idFilter } : null,
							error: null
						};
					}
					return { data: null, error: null };
				},
				then(resolve, reject) {
					let data = [];
					if (table === 'volunteer_signups') {
						data = signups;
					} else if (table === 'volunteer_event_hosts' || table === 'profiles') {
						data = [];
					}
					return Promise.resolve({ data, error: null }).then(resolve, reject);
				}
			};
			return query;
		}
	};
}

test('Requirement 1: migration seeds volunteer_emails secret and schedules volunteer-emails-5m pg_cron job behind pg_extension guard', () => {
	const migrationPath = path.join(
		repoRoot,
		'supabase/migrations/20261207210500_schedule_volunteer_emails_cron.sql'
	);
	assert.equal(fs.existsSync(migrationPath), true, 'Expected volunteer emails pg_cron migration');
	const sql = fs.readFileSync(migrationPath, 'utf8');

	assert.match(sql, /insert into private\.cron_secrets\s*\(name,\s*secret\)/i);
	assert.match(sql, /'volunteer_emails'/);
	assert.match(sql, /on conflict\s*\(name\)\s*do nothing/i);
	assert.match(sql, /if exists\s*\(select 1 from pg_extension where extname = 'pg_cron'\)/i);
	assert.match(sql, /cron\.unschedule\(jobid\)[\s\S]*where jobname = 'volunteer-emails-5m'/i);
	assert.match(sql, /cron\.schedule\(\s*'volunteer-emails-5m',\s*'\*\/5 \* \* \* \*'/i);
	assert.match(sql, /\/api\/cron\/volunteer-emails/);
	assert.match(sql, /'x-cron-secret'[\s\S]*where name = 'volunteer_emails'/i);
});

test('Requirement 4 & 6: merge tags remove duplicate fallback links while preserving action/calendar links and email URL counting deduplicates repeated URLs', () => {
	const { opportunity, assignments } = buildMultiShiftFixtures(2);
	const context = createMergeContext({
		event: {
			id: EVENT_ID,
			slug: 'innings-fest',
			title: 'Innings Fest Bike Valet',
			event_start: '2027-02-20T08:00:00Z',
			event_end: '2027-02-20T18:00:00Z',
			timezone: 'America/Phoenix'
		},
		opportunities: [opportunity],
		volunteer: { name: 'Alice Rider', email: 'alice@example.org' },
		assignments,
		origin: 'https://3fp.org',
		requireConfirmation: true
	});

	const rendered = renderEmailBody(
		'Hi {{volunteer_name}},\n\n{{shift_confirmation_block}}\n\n{{volunteer_portal_block}}',
		context
	);
	const calendarBlocks = buildShiftCalendarBlocks(context);

	assert.equal(rendered.html.includes('Buttons not working?'), false);
	assert.equal(rendered.html.includes('Link not working? Copy this URL:'), false);
	assert.equal(rendered.html.includes('Confirm shift'), true);
	assert.equal(rendered.html.includes('Cancel shift'), true);
	assert.equal(rendered.html.includes('Open volunteer portal'), true);
	assert.equal(calendarBlocks.html.includes('Add your shifts to calendar'), true);
	assert.equal(calendarBlocks.html.includes('Google Calendar'), true);
	assert.equal(calendarBlocks.html.includes('Apple/Outlook (.ics)'), true);

	// Deduplication: 6 distinct URLs repeated with uppercase host, trailing punctuation, and HTML entities count as 6 <= 9
	const repeatedPlain = Array.from(
		{ length: 6 },
		(_, i) => `https://3fp.org/shift/${i + 1}?a=1&b=2`
	)
		.flatMap((url) => [url, `${url}.`, url.replace('https://3fp.org', 'HTTPS://3FP.ORG')])
		.join(' ');
	const repeatedHtml = Array.from(
		{ length: 6 },
		(_, i) =>
			`<a href="https://3fp.org/shift/${i + 1}?a=1&amp;b=2">Shift ${i + 1}</a> https://3fp.org/shift/${i + 1}?a=1&b=2`
	).join(' ');
	assert.deepEqual(_detectContentIssues('Volunteer Reminder', repeatedPlain, repeatedHtml), []);

	// 10 distinct URLs still fail public MAX_URLS = 9
	const tenDistinctUrls = Array.from({ length: 10 }, (_, i) => `https://3fp.org/u/${i + 1}`).join(
		' '
	);
	const publicIssues = _detectContentIssues('Too Many Links', tenDistinctUrls, tenDistinctUrls);
	assert.equal(
		publicIssues.some((issue) => /10 links.*9 or fewer/i.test(issue)),
		true
	);

	// Policy checks (SUSPICIOUS_PATTERNS) remain active even when skipPublicCaps is true
	const spamIssues = _detectContentIssues(
		'Volunteer Update',
		'Win a casino jackpot today!',
		'<p>Win a casino jackpot today!</p>',
		{ skipPublicCaps: true }
	);
	assert.equal(
		spamIssues.some((issue) => /gambling language is not permitted/i.test(issue)),
		true
	);
});

test('Requirement 5: 10-shift confirmation reminder and 10-shift signup confirmation return HTTP 200 while unauthenticated volunteer-question with 10 distinct URLs returns HTTP 422', async () => {
	const { shifts, opportunity, assignments } = buildMultiShiftFixtures(10);
	const sesCaptured = [];
	const mockDb = createEmailApiSupabaseMock({
		eventId: EVENT_ID,
		contactEmail: 'host@example.org',
		signups: [{ id: SIGNUP_ALICE_ID, volunteer_email: 'alice@example.org' }]
	});

	globalThis.__volunteerCronCapsHarness.requestSupabase = mockDb;
	globalThis.__volunteerCronCapsHarness.serviceSupabase = mockDb;
	globalThis.__volunteerCronCapsHarness.sesSend = async (command) => {
		sesCaptured.push(command.input);
		return { MessageId: `ses-msg-${sesCaptured.length}` };
	};

	// 1. 10-shift confirmation reminder via internal volunteer-cron -> HTTP 200
	const mergeCtx = createMergeContext({
		event: {
			id: EVENT_ID,
			slug: 'innings-fest',
			title: 'Innings Fest Bike Valet',
			event_start: '2027-02-20T08:00:00Z',
			event_end: '2027-02-20T18:00:00Z',
			timezone: 'America/Phoenix'
		},
		opportunities: [opportunity],
		volunteer: { name: 'Alice Rider', email: 'alice@example.org' },
		assignments,
		origin: 'https://3fp.org',
		requireConfirmation: true
	});
	const renderedReminder = renderEmailBody(
		'Hi {{volunteer_name}},\n\n{{shift_confirmation_block}}',
		mergeCtx
	);
	const calendarBlocks = buildShiftCalendarBlocks(mergeCtx);
	const reminderRes = await postEmailApi(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/v1/email', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-internal-email-secret': 'test-service-role-key'
				},
				body: JSON.stringify({
					to: 'alice@example.org',
					subject: 'Confirm your 10 shifts for Innings Fest',
					html: `${renderedReminder.html}\n\n${calendarBlocks.html}`,
					text: `${renderedReminder.text}\n\n${calendarBlocks.text}`,
					tags: [
						{ Name: 'context', Value: 'volunteer-cron' },
						{ Name: 'volunteer_event_id', Value: EVENT_ID },
						{ Name: 'volunteer_email_template_id', Value: TEMPLATE_REMINDER_ID }
					]
				})
			}),
			getClientAddress: () => '198.51.100.10',
			cookies: { get: () => undefined }
		})
	);
	assert.ok([200, 202].includes(reminderRes.status));
	const lastReminderHtml = sesCaptured.at(-1)?.Content?.Simple?.Body?.Html?.Data ?? '';
	assert.equal(lastReminderHtml.includes('Confirm shift'), true);
	assert.equal(lastReminderHtml.includes('Cancel shift'), true);
	assert.equal(lastReminderHtml.includes('Add your shifts to calendar'), true);

	// 2. 10-shift signup confirmation via authenticated volunteer session -> HTTP 200
	globalThis.__volunteerCronCapsHarness.sessionUser = { id: 'user-alice' };
	const signupEmailPayload = buildVolunteerStatusUpdateEmail({
		event: {
			id: EVENT_ID,
			slug: 'innings-fest',
			title: 'Innings Fest Bike Valet',
			event_start: '2027-02-20T08:00:00Z',
			event_end: '2027-02-20T18:00:00Z',
			timezone: 'America/Phoenix'
		},
		opportunity,
		shifts,
		volunteer: { name: 'Alice Rider', email: 'alice@example.org' },
		eventUrl: 'https://3fp.org/volunteer/innings-fest',
		shiftsUrl: 'https://3fp.org/volunteer/shifts',
		status: 'approved'
	});
	assert.ok(signupEmailPayload);
	const signupRes = await postEmailApi(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/v1/email', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(signupEmailPayload)
			}),
			getClientAddress: () => '198.51.100.11',
			cookies: { get: () => 'session' }
		})
	);
	assert.ok([200, 202].includes(signupRes.status));

	// 3. Unauthenticated volunteer-question with 10 distinct URLs -> HTTP 422
	globalThis.__volunteerCronCapsHarness.sessionUser = null;
	const tenUrls = Array.from({ length: 10 }, (_, i) => `https://example.org/link-${i + 1}`).join(
		' '
	);
	const questionRes = await postEmailApi(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/v1/email', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					to: 'host@example.org',
					subject: 'Question about volunteer event',
					text: `Here are 10 links: ${tenUrls}`,
					tags: [
						{ Name: 'context', Value: 'volunteer-question' },
						{ Name: 'volunteer_event_id', Value: EVENT_ID }
					]
				})
			}),
			getClientAddress: () => '198.51.100.12',
			cookies: { get: () => undefined }
		})
	);
	assert.equal(questionRes.status, 422);
	const questionBody = await questionRes.json();
	assert.equal(
		questionBody.details.some((detail) => /9 or fewer links/i.test(detail)),
		true
	);

	// 4. Authorized volunteer-manager payload still rejects SUSPICIOUS_PATTERNS even with skipPublicCaps
	const badManagerValidation = _validateRequestPayload(
		{
			to: 'alice@example.org',
			subject: 'Volunteer update',
			text: 'Buy viagra at the bike valet',
			tags: [{ Name: 'context', Value: 'volunteer-manager' }]
		},
		{ skipPublicCaps: true }
	);
	assert.equal(
		badManagerValidation.errors.some((err) => /pharmaceutical solicitation/i.test(err)),
		true
	);
});

test('Requirements 2, 3, 8, 9, 10: cron verifies private.cron_secrets via RPC without env vars, tags volunteer-cron, scopes thank_you to checked_in when attendance recorded (with approved/confirmed fallback), and gates shift calendar blocks', async () => {
	const dbSecret = 'db-seeded-volunteer-cron-secret-hex';
	const eventRecord = {
		id: EVENT_ID,
		title: 'Innings Fest Bike Valet',
		slug: 'innings-fest',
		event_start: '2027-02-20T08:00:00Z',
		event_end: '2027-02-20T18:00:00Z',
		timezone: 'America/Phoenix',
		location_name: 'Tempe Beach Park',
		location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		contact_email: 'host@example.org',
		contact_phone: '555-0100',
		host_group_id: 'group-1',
		status: 'published'
	};
	const { opportunity } = buildMultiShiftFixtures(1);
	const shiftId = opportunity.shifts[0].id;

	let activeTemplates = [];
	let assignmentRows = [];
	const deliveries = new Map();
	let nextDeliveryId = 1;
	const sentPayloads = [];

	const cronSupabase = {
		rpc: async (fnName, params) => {
			if (fnName === 'verify_internal_cron_secret') {
				return {
					data: params?.secret_name === 'volunteer_emails' && params?.provided_secret === dbSecret,
					error: null
				};
			}
			return { data: false, error: null };
		},
		from(table) {
			const filters = [];
			let pendingInsert = null;
			let pendingUpdate = null;
			let selected = '';
			const query = {
				select(columns) {
					selected = String(columns ?? '');
					return query;
				},
				eq(col, val) {
					filters.push({ op: 'eq', col, val });
					return query;
				},
				in(col, val) {
					filters.push({ op: 'in', col, val });
					return query;
				},
				order() {
					return query;
				},
				insert(payload) {
					pendingInsert = payload;
					return query;
				},
				update(payload) {
					pendingUpdate = payload;
					return query;
				},
				maybeSingle: async () => {
					if (table === 'groups') {
						// PostgREST rejects the whole request for a column public.groups lacks.
						const unknown = selected
							.split(',')
							.find((column) => !['id', 'name', 'website_url'].includes(column));
						if (unknown) {
							return { data: null, error: { message: `column ${unknown} does not exist` } };
						}
						return { data: { id: 'group-1', name: 'Host Club' }, error: null };
					}
					if (table === 'volunteer_event_email_deliveries') {
						if (pendingInsert) {
							const key = `${pendingInsert.template_id}:${pendingInsert.volunteer_signup_id}`;
							if (deliveries.has(key)) {
								return { data: null, error: { code: '23505', message: 'duplicate' } };
							}
							const row = { id: `del-${nextDeliveryId++}`, ...pendingInsert };
							deliveries.set(key, row);
							return { data: row, error: null };
						}
						const idVal = filters.find((f) => f.col === 'id')?.val;
						const tplId = filters.find((f) => f.col === 'template_id')?.val;
						const signupId = filters.find((f) => f.col === 'volunteer_signup_id')?.val;
						let row = null;
						if (idVal) {
							for (const candidate of deliveries.values()) {
								if (candidate.id === idVal) {
									row = candidate;
									break;
								}
							}
						} else if (tplId && signupId) {
							row = deliveries.get(`${tplId}:${signupId}`) ?? null;
						}
						if (pendingUpdate && row) {
							Object.assign(row, pendingUpdate);
						}
						return { data: row, error: null };
					}
					return { data: null, error: null };
				},
				then(resolve, reject) {
					if (table === 'volunteer_event_emails') {
						if (pendingUpdate) {
							return Promise.resolve({ data: null, error: null }).then(resolve, reject);
						}
						return Promise.resolve({ data: activeTemplates, error: null }).then(resolve, reject);
					}
					if (table === 'volunteer_opportunities') {
						return Promise.resolve({ data: [opportunity], error: null }).then(resolve, reject);
					}
					if (table === 'volunteer_signups') {
						return Promise.resolve({
							data: [
								{
									id: SIGNUP_ALICE_ID,
									volunteer_email: 'alice@example.org',
									volunteer_name: 'Alice CheckedIn',
									volunteer_user_id: null
								},
								{
									id: SIGNUP_BOB_ID,
									volunteer_email: 'bob@example.org',
									volunteer_name: 'Bob ApprovedAbsent',
									volunteer_user_id: null
								},
								{
									id: SIGNUP_CAROL_ID,
									volunteer_email: 'carol@example.org',
									volunteer_name: 'Carol Confirmed',
									volunteer_user_id: null
								}
							],
							error: null
						}).then(resolve, reject);
					}
					if (table === 'volunteer_signup_shifts') {
						return Promise.resolve({ data: assignmentRows, error: null }).then(resolve, reject);
					}
					if (table === 'volunteer_event_email_deliveries' && pendingUpdate) {
						const idVal = filters.find((f) => f.col === 'id')?.val;
						for (const row of deliveries.values()) {
							if (row.id === idVal) Object.assign(row, pendingUpdate);
						}
						return Promise.resolve({ data: null, error: null }).then(resolve, reject);
					}
					return Promise.resolve({ data: [], error: null }).then(resolve, reject);
				}
			};
			return query;
		}
	};

	globalThis.__volunteerCronCapsHarness.serviceSupabase = cronSupabase;
	const captureFetch = async (_url, init) => {
		sentPayloads.push(JSON.parse(String(init?.body || '{}')));
		return new Response(JSON.stringify({ ok: true }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};

	// Unauthorized request rejected with 401
	const unauthRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': 'wrong-secret' }
			}),
			fetch: captureFetch,
			locals: { now: new Date('2027-02-21T12:00:00Z') }
		})
	);
	assert.equal(unauthRes.status, 401);

	// A. Check-In Mode recorded attendance (Alice checked_in, Bob approved/unmarked, Carol no_show)
	//    -> thank_you sends ONLY to Alice, omits calendar blocks, and tags context='volunteer-cron'
	assignmentRows = [
		{ id: 'a1', signup_id: SIGNUP_ALICE_ID, shift_id: shiftId, status: 'checked_in' },
		{ id: 'a2', signup_id: SIGNUP_BOB_ID, shift_id: shiftId, status: 'approved' },
		{ id: 'a3', signup_id: SIGNUP_CAROL_ID, shift_id: shiftId, status: 'no_show' }
	];
	activeTemplates = [
		{
			id: TEMPLATE_THANK_YOU_ID,
			event_id: EVENT_ID,
			email_type: 'thank_you',
			subject: 'Thank you for helping!',
			body: 'Hi {{volunteer_name}}, thanks for coming!',
			send_offset_minutes: -60,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		},
		{
			id: TEMPLATE_FOLLOW_UP_ID,
			event_id: EVENT_ID,
			email_type: 'follow_up',
			subject: 'Post-event follow up',
			body: 'Hi {{volunteer_name}}, here is our recap.',
			send_offset_minutes: -120,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		},
		{
			id: TEMPLATE_REMINDER_ID,
			event_id: EVENT_ID,
			email_type: 'reminder',
			subject: 'Reminder: see you soon!',
			body: 'Hi {{volunteer_name}}, remember your shift.',
			send_offset_minutes: 2160,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		}
	];

	const okRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': dbSecret }
			}),
			fetch: captureFetch,
			locals: { now: new Date('2027-02-21T12:00:00Z') }
		})
	);
	assert.equal(okRes.status, 200);

	const thankYouSends = sentPayloads.filter((p) => p.subject === 'Thank you for helping!');
	assert.deepEqual(
		thankYouSends.map((p) => p.to),
		['alice@example.org']
	);
	assert.equal(
		thankYouSends[0].tags.some((t) => t.Name === 'context' && t.Value === 'volunteer-cron'),
		true
	);
	assert.equal(thankYouSends[0].html.includes('Add your shifts to calendar'), false);

	const followUpSends = sentPayloads.filter((p) => p.subject === 'Post-event follow up');
	assert.ok(followUpSends.length >= 1);
	assert.equal(followUpSends[0].html.includes('Add your shifts to calendar'), false);

	// The reminder is only sent before the event starts.
	const reminderRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': dbSecret }
			}),
			fetch: captureFetch,
			locals: { now: new Date('2027-02-19T12:00:00Z') }
		})
	);
	assert.equal(reminderRes.status, 200);
	const reminderSends = sentPayloads.filter((p) => p.subject === 'Reminder: see you soon!');
	assert.equal(reminderSends.length, 2); // Alice + Bob (Carol is no_show)
	assert.equal(reminderSends[0].html.includes('Add your shifts to calendar'), true);

	// B. Zero checked_in and zero no_show rows -> thank_you falls back to approved & confirmed
	deliveries.clear();
	sentPayloads.length = 0;
	assignmentRows = [
		{ id: 'a2', signup_id: SIGNUP_BOB_ID, shift_id: shiftId, status: 'approved' },
		{ id: 'a3', signup_id: SIGNUP_CAROL_ID, shift_id: shiftId, status: 'confirmed' }
	];
	activeTemplates = [
		{
			id: TEMPLATE_THANK_YOU_ID,
			event_id: EVENT_ID,
			email_type: 'thank_you',
			subject: 'Thank you fallback!',
			body: 'Hi {{volunteer_name}}, thanks!',
			send_offset_minutes: -60,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		}
	];

	const fallbackRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': dbSecret }
			}),
			fetch: captureFetch,
			locals: { now: new Date('2027-02-21T12:00:00Z') }
		})
	);
	assert.equal(fallbackRes.status, 200);
	assert.deepEqual(sentPayloads.map((p) => p.to).sort(), ['bob@example.org', 'carol@example.org']);
	assert.equal(sentPayloads[0].html.includes('Add your shifts to calendar'), false);
});

test('Requirements 8, 9, 10: manual deliverVolunteerBroadcastEmail scopes thank_you to checked_in when attendance recorded, falls back when none, and appends shift calendar blocks only on pre-event reminders', async () => {
	const { opportunity } = buildMultiShiftFixtures(1);
	const shift = opportunity.shifts[0];
	const shiftMap = new Map([[shift.id, shift]]);
	const event = {
		id: EVENT_ID,
		slug: 'innings-fest',
		title: 'Innings Fest Bike Valet',
		event_start: '2027-02-20T08:00:00Z',
		event_end: '2027-02-20T18:00:00Z',
		timezone: 'America/Phoenix'
	};

	const volunteersWithAttendance = [
		{
			id: SIGNUP_ALICE_ID,
			name: 'Alice',
			email: 'alice@example.org',
			status: 'approved',
			assignments: [{ id: 'a1', shiftId: shift.id, status: 'checked_in' }]
		},
		{
			id: SIGNUP_BOB_ID,
			name: 'Bob',
			email: 'bob@example.org',
			status: 'approved',
			assignments: [{ id: 'a2', shiftId: shift.id, status: 'approved' }]
		},
		{
			id: SIGNUP_CAROL_ID,
			name: 'Carol',
			email: 'carol@example.org',
			status: 'no_show',
			assignments: [{ id: 'a3', shiftId: shift.id, status: 'no_show' }]
		}
	];

	const manualThankYouSends = [];
	await deliverVolunteerBroadcastEmail({
		subject: 'Thanks for volunteering',
		body: 'Hi {{volunteer_name}}, thank you!',
		emailType: 'thankyou',
		targetStatuses: ['approved', 'checked_in'],
		volunteers: volunteersWithAttendance,
		event,
		opportunityGroups: [opportunity],
		shiftMap,
		origin: 'https://3fp.org',
		createMergeContextFn: createMergeContext,
		renderSubjectFn: renderSubject,
		renderEmailBodyFn: renderEmailBody,
		buildShiftCalendarBlocksFn: buildShiftCalendarBlocks,
		sendEmailFn: async (payload) => {
			manualThankYouSends.push(payload);
			return { ok: true };
		},
		createVolunteerEventEmailFn: async () => ({ data: { last_sent_at: '2027-02-21T00:00:00Z' } })
	});
	assert.deepEqual(
		manualThankYouSends.map((p) => p.to),
		['alice@example.org']
	);
	assert.equal(manualThankYouSends[0].html.includes('Add your shifts to calendar'), false);

	// Fallback when zero checked_in / no_show rows exist
	const volunteersNoAttendance = [
		{
			id: SIGNUP_BOB_ID,
			name: 'Bob',
			email: 'bob@example.org',
			status: 'approved',
			assignments: [{ id: 'a2', shiftId: shift.id, status: 'approved' }]
		},
		{
			id: SIGNUP_CAROL_ID,
			name: 'Carol',
			email: 'carol@example.org',
			status: 'confirmed',
			assignments: [{ id: 'a3', shiftId: shift.id, status: 'confirmed' }]
		}
	];
	const manualFallbackSends = [];
	await deliverVolunteerBroadcastEmail({
		subject: 'Thanks fallback',
		body: 'Hi {{volunteer_name}}, thank you!',
		emailType: 'thank_you',
		targetStatuses: ['approved', 'confirmed'],
		volunteers: volunteersNoAttendance,
		event,
		opportunityGroups: [opportunity],
		shiftMap,
		origin: 'https://3fp.org',
		createMergeContextFn: createMergeContext,
		renderSubjectFn: renderSubject,
		renderEmailBodyFn: renderEmailBody,
		buildShiftCalendarBlocksFn: buildShiftCalendarBlocks,
		sendEmailFn: async (payload) => {
			manualFallbackSends.push(payload);
			return { ok: true };
		},
		createVolunteerEventEmailFn: async () => ({ data: { last_sent_at: '2027-02-21T00:00:00Z' } })
	});
	assert.deepEqual(manualFallbackSends.map((p) => p.to).sort(), [
		'bob@example.org',
		'carol@example.org'
	]);
	assert.equal(manualFallbackSends[0].html.includes('Add your shifts to calendar'), false);

	// Manual pre-event reminder includes "Add your shifts to calendar"
	const manualReminderSends = [];
	await deliverVolunteerBroadcastEmail({
		subject: 'Pre-event reminder',
		body: 'Hi {{volunteer_name}}, see you tomorrow!',
		emailType: 'reminder',
		sendOffsetMinutes: 2160,
		targetStatuses: ['approved', 'checked_in'],
		volunteers: volunteersNoAttendance,
		event,
		opportunityGroups: [opportunity],
		shiftMap,
		origin: 'https://3fp.org',
		createMergeContextFn: createMergeContext,
		renderSubjectFn: renderSubject,
		renderEmailBodyFn: renderEmailBody,
		buildShiftCalendarBlocksFn: buildShiftCalendarBlocks,
		sendEmailFn: async (payload) => {
			manualReminderSends.push(payload);
			return { ok: true };
		},
		createVolunteerEventEmailFn: async () => ({ data: { last_sent_at: '2027-02-19T00:00:00Z' } })
	});
	assert.equal(manualReminderSends.length, 2);
	assert.equal(manualReminderSends[0].html.includes('Add your shifts to calendar'), true);

	// Helper unit checks
	assert.equal(isThankYouEmailType('thank_you'), true);
	assert.equal(isThankYouEmailType('thankyou'), true);
	assert.equal(hasRecordedEventAttendance(volunteersWithAttendance), true);
	assert.equal(hasRecordedEventAttendance(volunteersNoAttendance), false);
	assert.equal(hasRecordedAttendanceFromCounts({ checkedIn: 0, noShow: 1 }), true);
	assert.equal(hasRecordedAttendanceFromCounts({ checkedIn: 0, noShow: 0, approved: 3 }), false);
	assert.deepEqual(resolveScheduledEmailTargetStatuses('thank_you', { hasAttendance: true }), [
		'checked_in'
	]);
	assert.deepEqual(resolveScheduledEmailTargetStatuses('thank_you', { hasAttendance: false }), [
		'approved',
		'confirmed'
	]);
	assert.equal(shouldIncludeShiftCalendarBlocks('reminder', 2160), true);
	assert.equal(shouldIncludeShiftCalendarBlocks('reminder', -60), false);
	assert.equal(shouldIncludeShiftCalendarBlocks('thank_you', -60), false);
	assert.equal(shouldIncludeShiftCalendarBlocks('follow_up', -60), false);
	assert.equal(
		filterCronEligibleVolunteers(volunteersWithAttendance, 'thank_you').onlyCheckedIn,
		true
	);
	assert.equal(
		filterCronEligibleAssignments(
			[
				{ id: '1', status: 'checked_in' },
				{ id: '2', status: 'approved' }
			],
			{ onlyCheckedIn: true }
		).length,
		1
	);
});

test('Requirement 7: /volunteer/[slug]/+page.svelte compiles cleanly and surfaces inline signup email warning with /volunteer/shifts link', () => {
	const pagePath = path.join(repoRoot, 'src/routes/volunteer/[slug]/+page.svelte');
	const source = fs.readFileSync(pagePath, 'utf8');
	const compiled = compile(source, { filename: pagePath, generate: 'client' });
	assert.ok(compiled.js.code.length > 0);
	assert.match(source, /emailWarning/);
	assert.match(source, /if \(emailResult && !emailResult\.ok\)/);
	assert.match(
		source,
		/\{#if bulkSubmit\.emailWarning\}[\s\S]*?role="status"[\s\S]*?href="\/volunteer\/shifts"/
	);
});

test('Zero, null, and non-finite send offsets are treated as unscheduled in cron and become eligible when rescheduled', async () => {
	const dbSecret = 'db-seeded-volunteer-cron-secret-hex';
	const eventStart = '2027-02-20T08:00:00Z';
	const eventStartMs = Date.parse(eventStart);
	const eventRecord = {
		id: EVENT_ID,
		title: 'Innings Fest Bike Valet',
		slug: 'innings-fest',
		event_start: eventStart,
		event_end: '2027-02-20T18:00:00Z',
		timezone: 'America/Phoenix',
		location_name: 'Tempe Beach Park',
		location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		contact_email: 'host@example.org',
		contact_phone: '555-0100',
		host_group_id: null,
		status: 'published'
	};

	// Direct helper checks for computeScheduledTime
	assert.equal(_computeScheduledTime(eventStart, 0), null);
	assert.equal(_computeScheduledTime(eventStart, -0), null);
	assert.equal(_computeScheduledTime(eventStart, '0'), null);
	assert.equal(_computeScheduledTime(eventStart, null), null);
	assert.equal(_computeScheduledTime(eventStart, undefined), null);
	assert.equal(_computeScheduledTime(eventStart, Number.NaN), null);
	assert.equal(_computeScheduledTime(eventStart, Number.POSITIVE_INFINITY), null);
	assert.equal(_computeScheduledTime(eventStart, Number.NEGATIVE_INFINITY), null);
	assert.equal(_computeScheduledTime(eventStart, 2160), eventStartMs - 2160 * 60_000);
	assert.equal(_computeScheduledTime(eventStart, -60), eventStartMs + 60 * 60_000);

	const { opportunity } = buildMultiShiftFixtures(1);
	const shiftId = opportunity.shifts[0].id;
	const ZERO_DRAFT_ID = '00000000-0000-4000-8000-000000002010';
	const NULL_OFFSET_ID = '00000000-0000-4000-8000-000000002011';
	const NON_FINITE_OFFSET_ID = '00000000-0000-4000-8000-000000002012';
	const INFINITY_OFFSET_ID = '00000000-0000-4000-8000-000000002013';

	let activeTemplates = [
		{
			id: ZERO_DRAFT_ID,
			event_id: EVENT_ID,
			email_type: 'reminder',
			subject: 'Unscheduled zero-hour draft',
			body: 'Hi {{volunteer_name}}, this should not send automatically.',
			send_offset_minutes: 0,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		},
		{
			id: NULL_OFFSET_ID,
			event_id: EVENT_ID,
			email_type: 'custom',
			subject: 'Null offset draft',
			body: 'Hi {{volunteer_name}}, null offset should not send.',
			send_offset_minutes: null,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		},
		{
			id: NON_FINITE_OFFSET_ID,
			event_id: EVENT_ID,
			email_type: 'custom',
			subject: 'NaN offset draft',
			body: 'Hi {{volunteer_name}}, NaN offset should not send.',
			send_offset_minutes: Number.NaN,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		},
		{
			id: INFINITY_OFFSET_ID,
			event_id: EVENT_ID,
			email_type: 'custom',
			subject: 'Infinity offset draft',
			body: 'Hi {{volunteer_name}}, Infinity offset should not send.',
			send_offset_minutes: Number.POSITIVE_INFINITY,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true,
			event: eventRecord
		}
	];

	// Direct helper check for filterDueTemplates at and after event_start
	assert.deepEqual(_filterDueTemplates(activeTemplates, new Date(eventStart)), []);
	assert.deepEqual(_filterDueTemplates(activeTemplates, new Date('2027-02-21T12:00:00Z')), []);

	const deliveries = new Map();
	let nextDeliveryId = 1;
	const templateLastSentUpdates = [];
	const sentPayloads = [];

	const cronSupabase = {
		rpc: async (fnName, params) => {
			if (fnName === 'verify_internal_cron_secret') {
				return {
					data: params?.secret_name === 'volunteer_emails' && params?.provided_secret === dbSecret,
					error: null
				};
			}
			return { data: false, error: null };
		},
		from(table) {
			const filters = [];
			let pendingInsert = null;
			let pendingUpdate = null;
			const query = {
				select() {
					return query;
				},
				eq(col, val) {
					filters.push({ op: 'eq', col, val });
					return query;
				},
				in(col, val) {
					filters.push({ op: 'in', col, val });
					return query;
				},
				order() {
					return query;
				},
				insert(payload) {
					pendingInsert = payload;
					return query;
				},
				update(payload) {
					pendingUpdate = payload;
					return query;
				},
				maybeSingle: async () => {
					if (table === 'volunteer_event_email_deliveries') {
						if (pendingInsert) {
							const key = `${pendingInsert.template_id}:${pendingInsert.volunteer_signup_id}`;
							if (deliveries.has(key)) {
								return { data: null, error: { code: '23505', message: 'duplicate' } };
							}
							const row = { id: `del-${nextDeliveryId++}`, ...pendingInsert };
							deliveries.set(key, row);
							return { data: row, error: null };
						}
						const idVal = filters.find((f) => f.col === 'id')?.val;
						const tplId = filters.find((f) => f.col === 'template_id')?.val;
						const signupId = filters.find((f) => f.col === 'volunteer_signup_id')?.val;
						let row = null;
						if (idVal) {
							for (const candidate of deliveries.values()) {
								if (candidate.id === idVal) {
									row = candidate;
									break;
								}
							}
						} else if (tplId && signupId) {
							row = deliveries.get(`${tplId}:${signupId}`) ?? null;
						}
						if (pendingUpdate && row) {
							Object.assign(row, pendingUpdate);
						}
						return { data: row, error: null };
					}
					return { data: null, error: null };
				},
				then(resolve, reject) {
					if (table === 'volunteer_event_emails') {
						if (pendingUpdate) {
							const idVal = filters.find((f) => f.col === 'id')?.val;
							templateLastSentUpdates.push({ id: idVal, ...pendingUpdate });
							return Promise.resolve({ data: null, error: null }).then(resolve, reject);
						}
						return Promise.resolve({ data: activeTemplates, error: null }).then(resolve, reject);
					}
					if (table === 'volunteer_opportunities') {
						return Promise.resolve({ data: [opportunity], error: null }).then(resolve, reject);
					}
					if (table === 'volunteer_signups') {
						return Promise.resolve({
							data: [
								{
									id: SIGNUP_ALICE_ID,
									volunteer_email: 'alice@example.org',
									volunteer_name: 'Alice Volunteer',
									volunteer_user_id: null
								}
							],
							error: null
						}).then(resolve, reject);
					}
					if (table === 'volunteer_signup_shifts') {
						return Promise.resolve({
							data: [
								{ id: 'a1', signup_id: SIGNUP_ALICE_ID, shift_id: shiftId, status: 'approved' }
							],
							error: null
						}).then(resolve, reject);
					}
					if (table === 'volunteer_event_email_deliveries' && pendingUpdate) {
						const idVal = filters.find((f) => f.col === 'id')?.val;
						for (const row of deliveries.values()) {
							if (row.id === idVal) Object.assign(row, pendingUpdate);
						}
						return Promise.resolve({ data: null, error: null }).then(resolve, reject);
					}
					return Promise.resolve({ data: [], error: null }).then(resolve, reject);
				}
			};
			return query;
		}
	};

	globalThis.__volunteerCronCapsHarness.serviceSupabase = cronSupabase;
	const captureFetch = async (_url, init) => {
		sentPayloads.push(JSON.parse(String(init?.body || '{}')));
		return new Response(JSON.stringify({ ok: true }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};

	// 1. At exact event_start: zero emails sent, zero delivery rows created, no last_sent_at updates
	const atStartRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': dbSecret }
			}),
			fetch: captureFetch,
			locals: { now: new Date(eventStart) }
		})
	);
	assert.equal(atStartRes.status, 200);
	const atStartBody = await atStartRes.json();
	assert.equal(atStartBody.message, 'No scheduled volunteer emails due.');
	assert.equal(atStartBody.checked, 4);
	assert.equal(sentPayloads.length, 0);
	assert.equal(deliveries.size, 0);
	assert.equal(templateLastSentUpdates.length, 0);

	// 2. After event_start: still zero emails sent and zero delivery rows created
	const afterStartRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': dbSecret }
			}),
			fetch: captureFetch,
			locals: { now: new Date('2027-02-21T12:00:00Z') }
		})
	);
	assert.equal(afterStartRes.status, 200);
	assert.equal(sentPayloads.length, 0);
	assert.equal(deliveries.size, 0);
	assert.equal(templateLastSentUpdates.length, 0);

	// 3. Reschedule the zero-hour draft to a positive offset (2160 minutes = 36h before event_start)
	//    -> becomes eligible for automatic cron delivery while null/non-finite drafts remain skipped
	activeTemplates = activeTemplates.map((tpl) =>
		tpl.id === ZERO_DRAFT_ID ? { ...tpl, send_offset_minutes: 2160 } : tpl
	);

	const rescheduledRes = await postVolunteerEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/volunteer-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': dbSecret }
			}),
			fetch: captureFetch,
			locals: { now: new Date('2027-02-19T00:00:00Z') }
		})
	);
	assert.equal(rescheduledRes.status, 200);
	const rescheduledBody = await rescheduledRes.json();
	assert.equal(rescheduledBody.processed, 1);
	assert.equal(sentPayloads.length, 1);
	assert.equal(sentPayloads[0].to, 'alice@example.org');
	assert.equal(sentPayloads[0].subject, 'Unscheduled zero-hour draft');
	assert.equal(deliveries.size, 1);
	assert.equal(deliveries.has(`${ZERO_DRAFT_ID}:${SIGNUP_ALICE_ID}`), true);
	assert.equal(templateLastSentUpdates.length, 1);
	assert.equal(templateLastSentUpdates[0].id, ZERO_DRAFT_ID);
});

test('cron drops scheduled emails that are more than two days late or reminders for a started event', () => {
	const eventStart = '2027-02-20T08:00:00Z';
	const template = (id, send_offset_minutes) => ({
		id,
		subject: 'Subject',
		body: 'Body',
		send_offset_minutes,
		last_sent_at: null,
		is_active: true,
		event: { event_start: eventStart, status: 'published' }
	});
	const dueIds = (templates, now) =>
		_filterDueTemplates(templates, new Date(now)).map((item) => item.template.id);
	const reminder = template('reminder', 2160); // due 2027-02-18T20:00Z
	const thankYou = template('thank_you', -120); // due 2027-02-20T10:00Z

	assert.deepEqual(dueIds([reminder], '2027-02-19T19:00:00Z'), ['reminder']);
	assert.deepEqual(
		dueIds([template('old', 10080)], '2027-02-19T21:00:00Z'),
		[],
		'over two days late'
	);
	assert.deepEqual(dueIds([template('late', 60)], eventStart), [], 'event already started');
	assert.deepEqual(dueIds([thankYou], '2027-02-21T09:00:00Z'), ['thank_you']);
	assert.deepEqual(dueIds([thankYou], '2027-03-20T10:00:00Z'), [], 'months late');
});
