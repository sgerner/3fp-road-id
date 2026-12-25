import { readCronSecret } from '#lib/server/cronAuth';
import { json } from '@sveltejs/kit';
import * as env from '$app/env/private';
import { getCronSecretVerifier } from '#lib/server/activities';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import {
	buildShiftCalendarBlocks,
	createMergeContext,
	renderEmailBody,
	renderSubject
} from '#lib/volunteer/merge-tags';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import { timingSafeStringEqual } from '#lib/server/security';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import {
	claimVolunteerEmailDelivery,
	finalizeAcceptedVolunteerEmailDelivery,
	recordFailedVolunteerEmailDelivery
} from '#lib/server/volunteerEmailDeliveries';
import {
	deriveCronVolunteerStatus,
	filterCronEligibleAssignments,
	filterCronEligibleVolunteers,
	normalizeAssignmentStatus,
	shouldIncludeShiftCalendarBlocks
} from '#lib/volunteer/attendance-workflows';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
// How late a scheduled email may still go out, e.g. after a cron outage.
const MAX_SEND_DELAY_MS = 2 * ONE_DAY_MS;

/**
 * @param {any} request
 */
async function enforceCronSecret(request) {
	const headerSecret = readCronSecret(request, 'volunteer_emails');
	if (!headerSecret) {
		return json({ error: 'Unauthorized cron request' }, { status: 401 });
	}

	try {
		const verifiedByDb = await getCronSecretVerifier('volunteer_emails', headerSecret);
		if (verifiedByDb) return null;
	} catch (error) {
		console.error('Unable to verify volunteer_emails cron secret via RPC', error);
	}

	const envSecret =
		env.CRON_SECRET || env.VOLUNTEER_EMAIL_CRON_SECRET || env.VERCEL_CRON_SECRET || null;
	if (envSecret && timingSafeStringEqual(headerSecret, envSecret)) {
		return null;
	}

	return json({ error: 'Unauthorized cron request' }, { status: 401 });
}

/**
 * @param {any} value
 */
function toNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/**
 * @param {any} value
 */
function toStringId(value) {
	if (value === null || value === undefined) return null;
	const str = String(value).trim();
	return str ? str : null;
}

/**
 * @param {any} value
 */
function parseTimestamp(value) {
	if (!value) return null;
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : time;
}

/**
 * @param {any} eventStart
 * @param {any} offsetMinutes
 */
function computeScheduledTime(eventStart, offsetMinutes) {
	const eventStartMs = parseTimestamp(eventStart);
	if (eventStartMs === null) return null;
	const offset = toNumber(offsetMinutes);
	if (offset === null || offset === 0) return null;
	return eventStartMs - offset * 60_000;
}

/**
 * @param {any} assignments
 */
function deriveVolunteerStatus(assignments) {
	return deriveCronVolunteerStatus(assignments);
}

/**
 * @param {any} row
 */
function normalizeAssignment(row) {
	if (!row) return null;
	const id = toStringId(row.id);
	const signupId = toStringId(row.signup_id ?? row.volunteer_signup_id ?? row.signupId);
	const shiftId = toStringId(row.shift_id ?? row.volunteer_shift_id ?? row.shiftId);
	const statusRaw = row.status || row.attendance_status || '';
	const status = normalizeAssignmentStatus(statusRaw) || 'pending';
	if (!signupId || !shiftId) return null;
	return { id, signupId, shiftId, status };
}

/**
 * @param {any} value
 * @param {any} [fallback]
 */
function safeTrim(value, fallback = '') {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed ? trimmed : fallback;
	}
	return fallback;
}

/**
 * @param {any} signup
 * @param {any} profile
 */
function resolveVolunteerName(signup, profile) {
	return (
		safeTrim(signup?.volunteer_name) ||
		safeTrim(signup?.full_name) ||
		safeTrim(profile?.full_name) ||
		safeTrim(signup?.volunteer_email) ||
		safeTrim(signup?.email) ||
		safeTrim(profile?.email) ||
		'Volunteer'
	);
}

/**
 * @param {any} signup
 * @param {any} profile
 */
function resolveVolunteerEmail(signup, profile) {
	return (
		safeTrim(signup?.volunteer_email) || safeTrim(signup?.email) || safeTrim(profile?.email) || ''
	);
}

/**
 * @param {any} supabase
 * @param {any} eventRecord
 */
async function loadEventContext(supabase, eventRecord) {
	const eventId = toStringId(eventRecord?.id);
	if (!eventId) return null;

	const [opportunityRes, signupRes, hostGroupRes] = await Promise.all([
		supabase
			.from('volunteer_opportunities')
			.select(
				'id,title,location_name,locationNotes:location_notes,description,shifts:volunteer_opportunity_shifts(id,starts_at,ends_at,timezone,location_name,location_address,notes)'
			)
			.eq('event_id', eventId)
			.order('title', { ascending: true }),
		supabase
			.from('volunteer_signups')
			.select('id,volunteer_email,volunteer_name,volunteer_user_id')
			.eq('event_id', eventId),
		eventRecord?.host_group_id
			? supabase
					.from('groups')
					.select('id,name,website_url')
					.eq('id', eventRecord.host_group_id)
					.maybeSingle()
			: Promise.resolve({ data: null, error: null })
	]);

	if (opportunityRes.error) throw opportunityRes.error;
	if (signupRes.error) throw signupRes.error;
	if (hostGroupRes.error) throw hostGroupRes.error;

	const opportunities = opportunityRes.data ?? [];
	const signups = signupRes.data ?? [];
	const hostGroup = hostGroupRes.data ?? null;

	const signupIds = signups
		.map((signup) => toStringId(signup.id))
		.filter((value) => value !== null);

	const assignmentsBySignup = new Map();
	if (signupIds.length) {
		const assignmentRes = await supabase
			.from('volunteer_signup_shifts')
			.select('id,signup_id,shift_id,status')
			.in('signup_id', signupIds);
		if (assignmentRes.error) throw assignmentRes.error;

		for (const row of assignmentRes.data ?? []) {
			const assignment = normalizeAssignment(row);
			if (!assignment) continue;
			if (!assignmentsBySignup.has(assignment.signupId)) {
				assignmentsBySignup.set(assignment.signupId, []);
			}
			assignmentsBySignup.get(assignment.signupId)?.push(assignment);
		}
	}

	const volunteerUserIds = new Set();
	const volunteerProfileIds = new Set();
	for (const signup of signups) {
		const userId = toStringId(signup.volunteer_user_id ?? signup.user_id);
		if (userId) volunteerUserIds.add(userId);
		const profileId = toStringId(signup.volunteer_profile_id ?? signup.profile_id);
		if (profileId) volunteerProfileIds.add(profileId);
	}

	const profilesByUserId = new Map();
	const profilesById = new Map();
	if (volunteerUserIds.size) {
		const profileRes = await supabase
			.from('profiles')
			.select('id,user_id,email,full_name,phone')
			.in('user_id', Array.from(volunteerUserIds));
		if (!profileRes.error && Array.isArray(profileRes.data)) {
			for (const profile of profileRes.data) {
				const userId = toStringId(profile.user_id);
				const profileId = toStringId(profile.id);
				if (userId) profilesByUserId.set(userId, profile);
				if (profileId) profilesById.set(profileId, profile);
			}
		}
	}
	if (volunteerProfileIds.size) {
		const profileRes = await supabase
			.from('profiles')
			.select('id,user_id,email,full_name,phone')
			.in('id', Array.from(volunteerProfileIds));
		if (!profileRes.error && Array.isArray(profileRes.data)) {
			for (const profile of profileRes.data) {
				const userId = toStringId(profile.user_id);
				const profileId = toStringId(profile.id);
				if (userId && !profilesByUserId.has(userId)) {
					profilesByUserId.set(userId, profile);
				}
				if (profileId) profilesById.set(profileId, profile);
			}
		}
	}

	const volunteers = signups
		.map((signup) => {
			const signupId = toStringId(signup.id);
			if (!signupId) return null;
			const assignments = assignmentsBySignup.get(signupId) ?? [];
			const normalizedAssignments = assignments.map((assignment) => ({
				id: assignment.id,
				shiftId: assignment.shiftId,
				status: assignment.status
			}));
			const status = deriveVolunteerStatus(normalizedAssignments);
			const profile =
				profilesByUserId.get(toStringId(signup.volunteer_user_id ?? signup.user_id)) ||
				profilesById.get(toStringId(signup.volunteer_profile_id ?? signup.profile_id)) ||
				null;
			const email = resolveVolunteerEmail(signup, profile);
			const name = resolveVolunteerName(signup, profile);
			return {
				id: signupId,
				email,
				name,
				status,
				assignments: normalizedAssignments
			};
		})
		.filter(Boolean);

	return { opportunities, volunteers, hostGroup };
}

/**
 * @param {any} param0
 */
async function processEmailTemplate({
	supabase,
	template,
	eventRecord,
	origin,
	fetchFn,
	now,
	reconciliationJournal
}) {
	const contextData = await loadEventContext(supabase, eventRecord);
	if (!contextData) {
		return { templateId: template.id, sent: 0, skipped: true, reason: 'missing_context' };
	}

	/** @type {any} */
	const eventDetailsForContext = {
		title: eventRecord?.title ?? 'Volunteer event',
		event_start: eventRecord?.event_start ?? eventRecord?.eventStart ?? null,
		event_end: eventRecord?.event_end ?? eventRecord?.eventEnd ?? null,
		timezone: eventRecord?.timezone ?? null,
		location_name: eventRecord?.location_name ?? eventRecord?.locationName ?? '',
		location_address: eventRecord?.location_address ?? eventRecord?.locationAddress ?? ''
	};

	const hostName =
		safeTrim(eventRecord?.host_name) ||
		safeTrim(contextData.hostGroup?.name) ||
		safeTrim(eventRecord?.contact_name);

	const templateEmailType = template.email_type ?? template.emailType ?? 'custom';
	const { volunteers: approvedVolunteers, onlyCheckedIn } = filterCronEligibleVolunteers(
		contextData.volunteers,
		templateEmailType
	);
	const includeCalendarBlocks = shouldIncludeShiftCalendarBlocks(
		templateEmailType,
		template.send_offset_minutes ?? template.sendOffsetMinutes ?? null
	);

	let sentCount = 0;
	let eligibleCount = 0;
	let pendingCount = 0;
	/** @type {any} */
	const errors = [];
	for (const volunteer of approvedVolunteers) {
		const to = safeTrim(volunteer.email);
		if (!to) continue;

		const assignments = filterCronEligibleAssignments(volunteer.assignments, { onlyCheckedIn });
		if (!assignments.length) continue;

		const mergeContext = createMergeContext({
			event: eventRecord,
			eventDetails: eventDetailsForContext,
			opportunities: contextData.opportunities,
			volunteer: { name: volunteer.name, email: to },
			assignments,
			host: {
				contactEmail:
					safeTrim(eventRecord?.contact_email) || safeTrim(eventRecord?.contactEmail) || '',
				contactPhone:
					safeTrim(eventRecord?.contact_phone) || safeTrim(eventRecord?.contactPhone) || '',
				hostName,
				website: safeTrim(contextData.hostGroup?.website_url)
			},
			origin,
			requireConfirmation: template.require_confirmation ?? template.requireConfirmation ?? false
		});

		const renderedSubject = renderSubject(template.subject ?? '', mergeContext);
		const subject = renderedSubject || template.subject || 'Volunteer update';
		const bodyOutput = renderEmailBody(template.body ?? '', mergeContext);
		const htmlBody = safeTrim(bodyOutput.html || '');
		const textBody = safeTrim(bodyOutput.text || '');
		if (!htmlBody && !textBody) continue;
		const calendarBlocks = includeCalendarBlocks
			? buildShiftCalendarBlocks(mergeContext)
			: { html: '', text: '' };
		const htmlWithCalendar = [htmlBody, calendarBlocks.html].filter(Boolean).join('\n\n');
		const textWithCalendar = [textBody, calendarBlocks.text].filter(Boolean).join('\n\n');
		eligibleCount += 1;

		const deliveryOptions = {
			now,
			...(reconciliationJournal ? { reconciliationJournal } : {})
		};
		/** @type {any} */
		let delivery;
		try {
			delivery = await claimVolunteerEmailDelivery(
				supabase,
				template.id,
				volunteer.id,
				to,
				deliveryOptions
			);
		} catch (error) {
			console.error('Unable to reserve scheduled volunteer email delivery', {
				templateId: template.id,
				volunteerId: volunteer.id,
				error
			});
			errors.push({ volunteerId: volunteer.id, message: 'Unable to reserve email delivery.' });
			continue;
		}

		if (delivery.state === 'sent') continue;
		if (delivery.state === 'ambiguous') {
			errors.push({
				volunteerId: volunteer.id,
				code: 'DELIVERY_OUTCOME_AMBIGUOUS',
				message:
					'Prior email delivery outcome could not be confirmed; automatic retry skipped to prevent duplicate email.'
			});
			continue;
		}
		if (delivery.state === 'pending' || !delivery.id) {
			pendingCount += 1;
			continue;
		}

		try {
			await sendEmail(
				{
					to,
					subject,
					html: htmlWithCalendar || undefined,
					text: textWithCalendar || undefined,
					replyTo:
						safeTrim(eventRecord?.contact_email) ||
						safeTrim(eventRecord?.contactEmail) ||
						undefined,
					tags: [
						{ Name: 'context', Value: 'volunteer-cron' },
						{ Name: 'volunteer_event_id', Value: toStringId(eventRecord?.id) ?? 'unknown' },
						{ Name: 'volunteer_email_template_id', Value: toStringId(template.id) ?? 'unknown' },
						{
							Name: 'volunteer_email_type',
							Value:
								safeTrim(template.email_type ?? template.emailType ?? 'custom').toLowerCase() ||
								'custom'
						}
					]
				},
				{ fetch: fetchFn }
			);
			sentCount += 1;
		} catch (error) {
			if (error?.code !== 'DELIVERY_OUTCOME_AMBIGUOUS') {
				try {
					await recordFailedVolunteerEmailDelivery(
						supabase,
						delivery.id,
						safeTrim(error?.message || 'send_failed').slice(0, 2000),
						{ now }
					);
				} catch (stateError) {
					console.error('Unable to store failed volunteer email delivery', {
						templateId: template.id,
						volunteerId: volunteer.id,
						error: stateError
					});
				}
			}
			errors.push({ volunteerId: volunteer.id, message: error?.message || 'send_failed' });
			continue;
		}

		const finalized = await finalizeAcceptedVolunteerEmailDelivery(
			supabase,
			{
				id: delivery.id,
				templateId: template.id,
				volunteerSignupId: volunteer.id,
				recipientEmail: to
			},
			deliveryOptions
		);
		if (!finalized.ok) {
			console.error('Email accepted but volunteer delivery status could not be stored', {
				templateId: template.id,
				volunteerId: volunteer.id,
				error: finalized.error
			});
			errors.push({
				volunteerId: volunteer.id,
				message: 'Email was accepted but its delivery status could not be recorded.'
			});
		}
	}

	const eventEndMs = parseTimestamp(eventRecord?.event_end ?? eventRecord?.eventEnd);
	const deliveryRoundComplete = eligibleCount > 0 && errors.length === 0 && pendingCount === 0;
	if (deliveryRoundComplete || (eventEndMs !== null && now.getTime() - eventEndMs > ONE_DAY_MS)) {
		const { error: templateUpdateError } = await supabase
			.from('volunteer_event_emails')
			.update({ last_sent_at: now.toISOString() })
			.eq('id', template.id);
		if (templateUpdateError) {
			console.error('Unable to update volunteer email template last_sent_at', {
				templateId: template.id,
				error: templateUpdateError
			});
			errors.push({
				templateId: template.id,
				message: 'Unable to record scheduled volunteer email template completion.'
			});
		}
	}

	return {
		templateId: template.id,
		sent: sentCount,
		recipients: approvedVolunteers.length,
		pending: pendingCount,
		errors
	};
}

/**
 * @param {any} records
 * @param {any} now
 */
function filterDueTemplates(records, now) {
	/** @type {any} */
	const due = [];
	for (const template of records ?? []) {
		if (!template) continue;
		if (template.is_active === false) continue;
		if (!safeTrim(template.subject) || !safeTrim(template.body)) continue;
		const eventRecord = template.event;
		if (!eventRecord || !eventRecord.event_start) continue;
		const eventStatus = safeTrim(eventRecord.status || eventRecord.volunteer_event_status);
		if (eventStatus && eventStatus !== 'published') continue;

		const offsetMinutes = toNumber(template.send_offset_minutes ?? template.sendOffsetMinutes);
		if (offsetMinutes === null || offsetMinutes === 0) continue;

		const scheduledTime = computeScheduledTime(eventRecord.event_start, offsetMinutes);
		if (scheduledTime === null) continue;
		if (scheduledTime > now.getTime()) continue;
		if (now.getTime() - scheduledTime > MAX_SEND_DELAY_MS) continue;
		// A reminder is useless, and confusing, once the event has started.
		if (offsetMinutes > 0 && now.getTime() >= Date.parse(eventRecord.event_start)) continue;

		const lastSentAt = parseTimestamp(template.last_sent_at ?? template.lastSentAt);
		if (lastSentAt !== null && lastSentAt >= scheduledTime - ONE_HOUR_MS) continue;

		due.push({ template, event: eventRecord, scheduledTime });
	}
	return due;
}

/**
 * @param {any} event
 */
async function handleCron(event) {
	const unauthorized = await enforceCronSecret(event.request);
	if (unauthorized) return unauthorized;

	const supabase = createServiceSupabaseClient();
	if (!supabase) {
		return json({ error: 'Supabase service role key is not configured.' }, { status: 500 });
	}

	const now = event?.locals?.now instanceof Date ? event.locals.now : new Date();
	const reconciliationJournal =
		event?.locals?.volunteerDeliveryJournal instanceof Map
			? event.locals.volunteerDeliveryJournal
			: undefined;
	const emailQuery = await supabase
		.from('volunteer_event_emails')
		.select(
			`id,event_id,email_type,subject,body,send_offset_minutes,require_confirmation,last_sent_at,is_active,event:volunteer_events(id,title,slug,event_start,event_end,timezone,location_name,location_address,contact_email,contact_phone,host_group_id,status)`
		);

	if (emailQuery.error) {
		return json({ error: emailQuery.error.message }, { status: 500 });
	}

	const dueTemplates = filterDueTemplates(emailQuery.data, now);
	if (!dueTemplates.length) {
		return json({
			message: 'No scheduled volunteer emails due.',
			checked: emailQuery.data?.length ?? 0
		});
	}

	const origin = getConfiguredPublicOrigin();
	/** @type {any} */
	const results = [];
	for (const item of dueTemplates) {
		try {
			const result = await processEmailTemplate({
				supabase,
				template: item.template,
				eventRecord: item.event,
				origin,
				fetchFn: event.fetch,
				now,
				reconciliationJournal
			});
			results.push(result);
		} catch (error) {
			// The response body is rarely seen (Cloudflare replaces 502s), so log here.
			console.error('Unable to process scheduled volunteer email', {
				templateId: item.template?.id,
				error
			});
			results.push({
				templateId: item.template?.id,
				sent: 0,
				error: error?.message || 'processing_failed'
			});
		}
	}

	const hasDeliveryErrors = results.some((result) => result.errors?.length || result.error);
	return json({ processed: results.length, results }, { status: hasDeliveryErrors ? 502 : 200 });
}

export const GET = handleCron;
export const POST = handleCron;
export const _computeScheduledTime = computeScheduledTime;
export const _filterDueTemplates = filterDueTemplates;
