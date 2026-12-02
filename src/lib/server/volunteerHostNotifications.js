import { json } from '@sveltejs/kit';
import {
	enforceRateLimit as defaultEnforceRateLimit,
	readJsonBody as defaultReadJsonBody
} from './security.js';
import {
	fetchList as defaultFetchList,
	fetchSingle as defaultFetchSingle,
	loadAssignmentContext as defaultLoadAssignmentContext,
	normalizeId
} from '../../routes/volunteer/shifts/shift-actions.server.js';
import { resolveVolunteerResponseEntries } from '../volunteer/responses.js';

let sessionModulePromise = null;
let emailModulePromise = null;
let publicOriginModulePromise = null;

function loadSessionModule() {
	if (!sessionModulePromise) {
		sessionModulePromise = import('./session.js').catch((error) => {
			sessionModulePromise = null;
			throw error;
		});
	}
	return sessionModulePromise;
}

function loadEmailModule() {
	if (!emailModulePromise) {
		emailModulePromise = import('./email.js').catch((error) => {
			emailModulePromise = null;
			throw error;
		});
	}
	return emailModulePromise;
}

function loadPublicOriginModule() {
	if (!publicOriginModulePromise) {
		publicOriginModulePromise = import('./publicOrigin.js').catch((error) => {
			publicOriginModulePromise = null;
			throw error;
		});
	}
	return publicOriginModulePromise;
}

const NOTIFICATION_TYPES = new Set(['register', 'cancel']);
const MAX_ASSIGNMENTS_PER_REQUEST = 20;

/**
 * @param {any} value
 */
function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {any} value
 */
function truthy(value) {
	if (value === true) return true;
	if (value === false) return false;
	const normalized = safeTrim(value).toLowerCase();
	if (!normalized) return false;
	return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

/**
 * @param {any} user
 * @param {any} signup
 */
function ownsAssignment(user, signup) {
	if (!user?.id || !signup) return false;
	if (String(signup.volunteer_user_id || '') === String(user.id)) return true;
	const userEmail = safeTrim(user.email).toLowerCase();
	const signupEmail = safeTrim(signup.volunteer_email).toLowerCase();
	return Boolean(userEmail && signupEmail && userEmail === signupEmail);
}

/**
 * @param {any} type
 * @param {any} assignment
 */
function matchesNotificationType(type, assignment) {
	const cancelled =
		Boolean(assignment?.cancelled_at) ||
		['cancelled', 'no_show', 'declined'].includes(safeTrim(assignment?.status).toLowerCase());
	return type === 'cancel' ? cancelled : !cancelled;
}

/**
 * @param {any} value
 */
function escapeHtml(value) {
	return safeTrim(value)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

/**
 * @param {any} value
 * @param {any} timezone
 * @param {any} [options]
 */
function formatDateTime(value, timezone, options = {}) {
	if (!value) return '';
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	try {
		return new Intl.DateTimeFormat('en-US', {
			timeZone: timezone || 'UTC',
			...options
		}).format(date);
	} catch (error) {
		console.warn('Unable to format volunteer host notification time', error);
		return new Intl.DateTimeFormat('en-US', options).format(date);
	}
}

/**
 * @param {any} param0
 */
function formatShiftWindow({ shift, event, includeDate = true }) {
	if (!shift) return '';
	const timezone =
		shift.timezone ||
		shift.time_zone ||
		shift.timeZone ||
		event?.timezone ||
		event?.time_zone ||
		'UTC';
	const startsAt = shift.starts_at || shift.startsAt || null;
	const endsAt = shift.ends_at || shift.endsAt || null;
	const dateLabel = includeDate
		? formatDateTime(startsAt || endsAt, timezone, {
				weekday: 'short',
				month: 'short',
				day: 'numeric'
			})
		: '';
	const startTime = startsAt
		? formatDateTime(startsAt, timezone, { hour: 'numeric', minute: '2-digit' })
		: '';
	const endTime = endsAt
		? formatDateTime(endsAt, timezone, { hour: 'numeric', minute: '2-digit' })
		: '';
	if (startTime && endTime) {
		return dateLabel ? `${dateLabel} • ${startTime} – ${endTime}` : `${startTime} – ${endTime}`;
	}
	return dateLabel || startTime || endTime || '';
}

/**
 * @param {any} origin
 * @param {any} event
 */
function buildManageUrl(origin, event) {
	const base = origin || '';
	const slug = safeTrim(event?.slug);
	if (!base) return '';
	if (slug) return `${base.replace(/\/$/, '')}/volunteer/${encodeURIComponent(slug)}/manage`;
	return `${base.replace(/\/$/, '')}/volunteer/shifts`;
}

/**
 * @param {any} fetchImpl
 * @param {any} eventRecord
 * @param {{ fetchSingle?: typeof defaultFetchSingle, fetchList?: typeof defaultFetchList }} [helpers]
 */
export async function loadEventHostRecipients(fetchImpl, eventRecord, helpers = {}) {
	const fetchSingle = helpers.fetchSingle ?? defaultFetchSingle;
	const fetchList = helpers.fetchList ?? defaultFetchList;
	const recipients = new Map();
	const eventId = normalizeId(eventRecord?.id);
	const hostUserId = normalizeId(eventRecord?.host_user_id ?? eventRecord?.hostUserId);
	const hostGroupId = normalizeId(eventRecord?.host_group_id ?? eventRecord?.hostGroupId);

	/** @type {any} */
	const addRecipient = (record) => {
		if (!record) return;
		const email =
			safeTrim(
				record.email ??
					record.profile?.email ??
					record.profile?.email_address ??
					record.user?.email ??
					record.contact_email ??
					null
			) || '';
		if (!email) return;
		const key = email.toLowerCase();
		if (recipients.has(key)) return;
		const name =
			safeTrim(
				record.full_name ??
					record.name ??
					record.profile?.full_name ??
					record.profile?.name ??
					record.user?.full_name ??
					null
			) || '';
		recipients.set(key, { email, name });
	};

	if (hostUserId) {
		const profile = await fetchSingle(fetchImpl, 'profiles', {
			params: {
				user_id: `eq.${hostUserId}`,
				select: 'user_id,email,full_name',
				single: 'true'
			}
		}).catch((error) => {
			if (error?.status === 404 || error?.status === 403) return null;
			throw error;
		});
		if (profile) addRecipient(profile);
	}

	if (eventId) {
		const hostRows = await fetchList(fetchImpl, 'v-volunteer-event-hosts-with-profiles', {
			params: {
				event_id: `eq.${eventId}`
			}
		});
		for (const host of hostRows ?? []) {
			addRecipient(host);
		}
	}

	if (hostGroupId) {
		const ownerRows = await fetchList(fetchImpl, 'group-members', {
			params: {
				group_id: `eq.${hostGroupId}`,
				role: 'eq.owner',
				select: 'user_id,profile:profiles(email,full_name)'
			}
		});
		for (const owner of ownerRows ?? []) {
			addRecipient(owner);
		}
	}

	return Array.from(recipients.values());
}

/**
 * @param {any} fetchImpl
 * @param {any} eventId
 * @param {any[]} eventContexts
 * @param {{ fetchList?: typeof defaultFetchList }} [helpers]
 */
export async function loadEventSignupResponseEntries(
	fetchImpl,
	eventId,
	eventContexts,
	helpers = {}
) {
	const fetchList = helpers.fetchList ?? defaultFetchList;
	const normalizedEventId = normalizeId(eventId);
	const signupIds = [
		...new Set(
			(eventContexts ?? [])
				.map((context) => normalizeId(context?.signup?.id))
				.filter((id) => id !== null && id !== undefined)
		)
	];
	if (!normalizedEventId || !signupIds.length) {
		return [];
	}

	const [customQuestions, signupResponses] = await Promise.all([
		fetchList(fetchImpl, 'volunteer-custom-questions', {
			params: {
				event_id: `eq.${normalizedEventId}`,
				order: 'position.asc'
			}
		}),
		fetchList(fetchImpl, 'volunteer-signup-responses', {
			params: {
				signup_id: `in.(${signupIds.join(',')})`,
				order: 'created_at.asc'
			}
		})
	]);

	if (!signupResponses?.length) {
		return [];
	}

	const opportunityTitlesById = new Map();
	for (const context of eventContexts ?? []) {
		const oppId = normalizeId(context?.opportunity?.id);
		const oppTitle = safeTrim(context?.opportunity?.title);
		if (oppId !== null && oppId !== undefined && oppTitle) {
			opportunityTitlesById.set(String(oppId), oppTitle);
		}
	}

	return resolveVolunteerResponseEntries(signupResponses, customQuestions, {
		opportunityTitlesById,
		prefixOpportunityTitle: opportunityTitlesById.size > 1
	});
}

/**
 * @param {any} param0
 */
export function buildEmailContent({ type, eventRecord, contexts, responseEntries = [], origin }) {
	const eventTitle = safeTrim(eventRecord?.title) || 'Volunteer event';

	const firstContext = contexts[0] || {};
	const { signup } = firstContext;
	const volunteerName = safeTrim(signup?.volunteer_name);

	const action =
		type === 'register'
			? 'has signed up for the following shifts'
			: 'has cancelled the following shifts';

	const shiftLines = contexts
		.map((context) => {
			const opportunityTitle = safeTrim(context.opportunity?.title) || 'Volunteer shift';
			const shiftSchedule = formatShiftWindow({ shift: context.shift, event: eventRecord });
			return `<li><strong>${escapeHtml(opportunityTitle)}</strong>: ${escapeHtml(shiftSchedule)}</li>`;
		})
		.join('');

	const lines = `<p><strong>${escapeHtml(
		volunteerName
	)}</strong> ${action} for ${escapeHtml(eventTitle)}:</p><ul>${shiftLines}</ul>`;

	const manageUrl = buildManageUrl(origin, eventRecord);
	const subjectPrefix = type === 'register' ? 'New volunteer signup' : 'Volunteer cancellation';
	const subject = `${subjectPrefix}: ${eventTitle}`;

	/** @type {any} */
	const volunteerDetailsHtml = [
		volunteerName ? `<strong>Name:</strong> ${escapeHtml(volunteerName)}` : null,
		signup?.volunteer_email
			? `<strong>Email:</strong> ${escapeHtml(signup.volunteer_email)}`
			: null,
		signup?.volunteer_phone ? `<strong>Phone:</strong> ${escapeHtml(signup.volunteer_phone)}` : null
	]
		.filter(Boolean)
		.join('<br />');

	/** @type {any} */
	const volunteerDetailsText = [
		volunteerName ? `Name: ${volunteerName}` : null,
		signup?.volunteer_email ? `Email: ${signup.volunteer_email}` : null,
		signup?.volunteer_phone ? `Phone: ${signup.volunteer_phone}` : null
	]
		.filter(Boolean)
		.join('\n');

	const textLines = contexts.map(
		(c) => `- ${c.opportunity?.title}: ${formatShiftWindow({ shift: c.shift, event: eventRecord })}`
	);

	const showResponses =
		type === 'register' && Array.isArray(responseEntries) && responseEntries.length > 0;
	const responsesText = showResponses
		? responseEntries.map((entry) => `- ${entry.label}: ${entry.value}`).join('\n')
		: '';
	const responsesHtml = showResponses
		? responseEntries
				.map((entry) => `<strong>${escapeHtml(entry.label)}:</strong> ${escapeHtml(entry.value)}`)
				.join('<br />')
		: '';

	/** @type {any} */
	const textParts = [
		`Hello host,`,
		'',
		`${volunteerName} ${action} for ${eventTitle}:`,
		...textLines,
		volunteerDetailsText ? `\nVolunteer contact:\n${volunteerDetailsText}` : null,
		responsesText ? `\nSignup responses:\n${responsesText}` : null,
		manageUrl ? `\nReview the roster: ${manageUrl}` : null,
		'',
		'Thanks for supporting your volunteer team!'
	].filter(Boolean);

	/** @type {any} */
	const htmlParts = [
		'<p>Hello host,</p>',
		lines,
		volunteerDetailsHtml
			? `<p><strong>Volunteer contact</strong><br />${volunteerDetailsHtml}</p>`
			: '',
		responsesHtml ? `<p><strong>Signup responses</strong><br />${responsesHtml}</p>` : '',
		manageUrl
			? `<p><a href="${escapeHtml(
					manageUrl
				)}" style="color:#2563eb;text-decoration:underline;">Open event management</a></p>`
			: '',
		'<p>Thanks for supporting your volunteer team!</p>'
	].filter(Boolean);

	return {
		subject,
		text: textParts.join('\n'),
		html: htmlParts.join('\n')
	};
}

/**
 * Creates the POST handler for `/api/v1/volunteer-host-notifications`.
 *
 * @param {{
 *   resolveVerifiedSession?: (cookies: any) => Promise<any>,
 *   enforceRateLimit?: typeof defaultEnforceRateLimit,
 *   readJsonBody?: typeof defaultReadJsonBody,
 *   sendEmail?: (requestBody: any, options?: any) => Promise<any>,
 *   getConfiguredPublicOrigin?: () => Promise<string> | string,
 *   loadAssignmentContext?: (fetchImpl: any, assignmentId: any) => Promise<any>,
 *   fetchList?: typeof defaultFetchList,
 *   fetchSingle?: typeof defaultFetchSingle
 * }} [dependencies]
 */
export function createVolunteerHostNotificationsHandler(dependencies = {}) {
	const resolveVerifiedSession =
		dependencies.resolveVerifiedSession ??
		(async (cookies) => {
			const mod = await loadSessionModule();
			return mod.resolveVerifiedSession(cookies);
		});
	const enforceRateLimit = dependencies.enforceRateLimit ?? defaultEnforceRateLimit;
	const readJsonBody = dependencies.readJsonBody ?? defaultReadJsonBody;
	const sendEmail =
		dependencies.sendEmail ??
		(async (requestBody, options) => {
			const mod = await loadEmailModule();
			return mod.sendServerEmail(requestBody, options);
		});
	const getConfiguredPublicOrigin =
		dependencies.getConfiguredPublicOrigin ??
		(async () => {
			const mod = await loadPublicOriginModule();
			return mod.getConfiguredPublicOrigin();
		});
	const loadAssignmentContext = dependencies.loadAssignmentContext ?? defaultLoadAssignmentContext;
	const fetchList = dependencies.fetchList ?? defaultFetchList;
	const fetchSingle = dependencies.fetchSingle ?? defaultFetchSingle;

	return async (event) => {
		const { user } = await resolveVerifiedSession(event.cookies);
		if (!user?.id) return json({ error: 'Authentication required.' }, { status: 401 });
		const limited = enforceRateLimit(event, {
			name: 'volunteer-host-notification',
			limit: 30,
			windowMs: 10 * 60 * 1000,
			key: user.id
		});
		if (limited) return limited;

		const parsedBody = await readJsonBody(event.request, { maxBytes: 16 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		const body = parsedBody.value;
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return json({ error: 'Invalid request body.' }, { status: 400 });
		}

		const typeRaw = safeTrim(body?.type).toLowerCase();
		if (!NOTIFICATION_TYPES.has(typeRaw)) {
			return json({ error: 'Unsupported notification type.' }, { status: 400 });
		}

		const assignmentId = normalizeId(body?.assignment_id);
		const assignmentIdsRaw = Array.isArray(body?.assignment_ids) ? body.assignment_ids : [];
		let assignmentIds = [assignmentId, ...assignmentIdsRaw]
			.map(normalizeId)
			.filter((id) => id !== null && String(id).length <= 100);

		if (assignmentIds.length === 0) {
			return json({ error: 'assignment_id or assignment_ids is required.' }, { status: 400 });
		}
		assignmentIds = [...new Set(assignmentIds)].slice(0, MAX_ASSIGNMENTS_PER_REQUEST);

		const contexts = await Promise.all(
			assignmentIds.map((id) =>
				loadAssignmentContext(event.fetch, id).catch((err) => {
					console.warn(`Failed to load context for assignment ${id}`, err);
					return null;
				})
			)
		).then((results) =>
			results.filter(
				(context) =>
					context &&
					ownsAssignment(user, context.signup) &&
					matchesNotificationType(typeRaw, context.assignment)
			)
		);

		if (contexts.length === 0) {
			return json({ error: 'No valid assignment contexts could be loaded.' }, { status: 404 });
		}

		const contextsByEvent = contexts.reduce((acc, context) => {
			const eventId = /** @type {any} */ (context).event?.id;
			if (!eventId) return acc;
			if (!acc.has(eventId)) {
				acc.set(eventId, []);
			}
			acc.get(eventId).push(context);
			return acc;
		}, new Map());

		let sentCount = 0;
		/** @type {any} */
		const sendErrors = [];

		for (const [eventId, eventContexts] of contextsByEvent.entries()) {
			const firstContext = eventContexts[0];
			const { event: eventRecord } = firstContext;

			if (!eventRecord) continue;

			const notificationsEnabled =
				typeRaw === 'register'
					? truthy(eventRecord.register_notifications ?? eventRecord.registerNotifications)
					: truthy(eventRecord.cancel_notifications ?? eventRecord.cancelNotifications);

			if (!notificationsEnabled) {
				continue;
			}

			const recipients = await loadEventHostRecipients(event.fetch, eventRecord, {
				fetchSingle,
				fetchList
			});
			if (!recipients.length) {
				continue;
			}

			const responseEntries =
				typeRaw === 'register'
					? await loadEventSignupResponseEntries(event.fetch, eventId, eventContexts, {
							fetchList
						}).catch((error) => {
							console.warn(
								`Failed to load volunteer signup responses for host notification on event ${eventId}`,
								error
							);
							return [];
						})
					: [];

			const emailContent = buildEmailContent({
				type: typeRaw,
				eventRecord,
				contexts: eventContexts,
				responseEntries,
				origin: await getConfiguredPublicOrigin()
			});

			try {
				/** @type {any} */
				const tags = [
					{ Name: 'context', Value: 'volunteer-host-notification-bulk' },
					{ Name: 'volunteer_event_id', Value: String(eventId) },
					{ Name: 'volunteer_notification_type', Value: typeRaw }
				];

				await sendEmail(
					{
						to: recipients.map((entry) => entry.email),
						subject: emailContent.subject,
						text: emailContent.text,
						html: emailContent.html,
						replyTo: safeTrim(eventRecord.contact_email ?? eventRecord.contactEmail) || undefined,
						tags
					},
					{ fetch: event.fetch }
				);
				sentCount += recipients.length;
			} catch (error) {
				console.error(
					`Failed to send bulk volunteer host notification for event ${eventId}`,
					error
				);
				sendErrors.push({
					eventId,
					message: error?.message || 'Email send failed.'
				});
			}
		}

		return json(
			{
				success: sendErrors.length === 0,
				error: sendErrors.length ? 'One or more host notification emails failed.' : undefined,
				recipients: sentCount,
				failedEvents: sendErrors.length,
				errors: sendErrors
			},
			{ status: sendErrors.length ? 502 : 200 }
		);
	};
}
