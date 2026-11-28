import {
	buildEventUpdatePayload,
	buildOpportunityPayload,
	buildShiftPayload,
	buildQuestionPayload,
	buildEmailPayload
} from '#lib/components/volunteer/form-utils.js';

function slugifyKey(text) {
	return String(text || '')
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, '')
		.replace(/\s+/g, '-')
		.replace(/-+/g, '-');
}

function isSentOrImmediateEmail(email) {
	if (!email) return false;
	return Boolean(email.lastSentAt || email.emailType === 'immediate');
}

/**
 * Captures the persisted database IDs for opportunities, shifts, custom questions, and scheduled emails.
 *
 * @param {{
 *   opportunities?: any[],
 *   customQuestions?: any[],
 *   eventEmails?: any[]
 * }} state
 */
export function createPersistedSnapshot({
	opportunities = [],
	customQuestions = [],
	eventEmails = []
} = {}) {
	/** @type {Map<string, { id: string, title: string, shiftIds: Set<string> }>} */
	const persistedOpportunities = new Map();
	for (const opp of opportunities) {
		if (!opp?.id) continue;
		const oppId = String(opp.id);
		const shiftIds = new Set(
			(opp.shifts ?? []).filter((shift) => shift?.id).map((shift) => String(shift.id))
		);
		persistedOpportunities.set(oppId, {
			id: oppId,
			title: String(opp.title ?? ''),
			shiftIds
		});
	}

	const persistedQuestions = new Set(customQuestions.filter((q) => q?.id).map((q) => String(q.id)));
	const persistedEmails = new Set(
		eventEmails
			.filter((email) => email?.id && !isSentOrImmediateEmail(email))
			.map((email) => String(email.id))
	);

	return {
		opportunities: persistedOpportunities,
		questions: persistedQuestions,
		emails: persistedEmails
	};
}

/**
 * Detects persisted roles or shifts that would be deleted if the current form state is saved.
 *
 * @param {{
 *   opportunities?: any[],
 *   persistedSnapshot?: ReturnType<typeof createPersistedSnapshot>
 * }} params
 */
export function findDeletedPublishedEntities({ opportunities = [], persistedSnapshot }) {
	if (!persistedSnapshot?.opportunities) {
		return { deletedRoleCount: 0, deletedShiftCount: 0, hasDeletions: false };
	}

	const currentOppMap = new Map(
		(opportunities ?? []).filter((opp) => opp?.id).map((opp) => [String(opp.id), opp])
	);

	let deletedRoleCount = 0;
	let deletedShiftCount = 0;

	for (const [oppId, persistedOpp] of persistedSnapshot.opportunities.entries()) {
		const currentOpp = currentOppMap.get(oppId);
		if (!currentOpp) {
			deletedRoleCount += 1;
			deletedShiftCount += persistedOpp.shiftIds.size;
			continue;
		}
		const currentShiftIds = new Set(
			(currentOpp.shifts ?? []).filter((shift) => shift?.id).map((shift) => String(shift.id))
		);
		for (const shiftId of persistedOpp.shiftIds) {
			if (!currentShiftIds.has(shiftId)) {
				deletedShiftCount += 1;
			}
		}
	}

	return {
		deletedRoleCount,
		deletedShiftCount,
		hasDeletions: deletedRoleCount > 0 || deletedShiftCount > 0
	};
}

function buildUniqueFieldKeys(questions) {
	const used = new Set();
	return questions.map((question, index) => {
		const rawBase =
			slugifyKey(question.fieldKey) || slugifyKey(question.label) || `question-${index + 1}`;
		let candidate = rawBase;
		let suffix = 2;
		while (used.has(candidate)) {
			candidate = `${rawBase}-${suffix++}`;
		}
		used.add(candidate);
		return candidate;
	});
}

function normalizeShiftTimes(shift, fallbackStart, fallbackEnd) {
	const startsAt = shift?.startsAt || fallbackStart || '';
	const endsAt = shift?.endsAt || fallbackEnd || '';
	if (!startsAt && !endsAt) return null;
	const resolvedStart = startsAt || endsAt;
	return {
		startsAt: resolvedStart,
		endsAt: endsAt || resolvedStart
	};
}

/**
 * Reconciles an existing volunteer event and all child opportunities, shifts, questions, and emails
 * in place by ID so existing rows keep their UUIDs (preserving volunteer signups and responses).
 *
 * @param {{
 *   eventId: string,
 *   eventDetails: Record<string, any>,
 *   targetStatus: string,
 *   opportunities?: any[],
 *   customQuestions?: any[],
 *   eventEmails?: any[],
 *   persistedSnapshot: ReturnType<typeof createPersistedSnapshot>,
 *   api: {
 *     updateEvent: (id: string, body: any, options?: any) => Promise<any>,
 *     createOpportunity: (body: any, options?: any) => Promise<any>,
 *     updateOpportunity: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteOpportunity: (id: string, options?: any) => Promise<any>,
 *     createShift: (body: any, options?: any) => Promise<any>,
 *     updateShift: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteShift: (id: string, options?: any) => Promise<any>,
 *     createQuestion: (body: any, options?: any) => Promise<any>,
 *     updateQuestion: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteQuestion: (id: string, options?: any) => Promise<any>,
 *     createEmail: (body: any, options?: any) => Promise<any>,
 *     updateEmail: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteEmail: (id: string, options?: any) => Promise<any>
 *   },
 *   apiOptions?: Record<string, any>
 * }} params
 */
export async function reconcileVolunteerEventGraph({
	eventId,
	eventDetails,
	targetStatus,
	opportunities = [],
	customQuestions = [],
	eventEmails = [],
	persistedSnapshot,
	api,
	apiOptions = {}
}) {
	if (!eventId) {
		throw new Error('Missing volunteer event ID.');
	}
	if (!eventDetails?.title?.trim()) {
		throw new Error('Event title is required.');
	}
	if (!eventDetails?.eventStart) {
		throw new Error('Event start date and time are required.');
	}

	for (let idx = 0; idx < opportunities.length; idx += 1) {
		if (!opportunities[idx]?.title?.trim()) {
			throw new Error(`Role ${idx + 1} needs a title before saving (or remove the unused role).`);
		}
	}

	for (let idx = 0; idx < customQuestions.length; idx += 1) {
		if (!customQuestions[idx]?.label?.trim()) {
			throw new Error(
				`Question ${idx + 1} needs a label before saving (or remove the unused question).`
			);
		}
	}

	/** @type {Record<string, any>} */
	const nextEventDetails = {
		...eventDetails,
		title: eventDetails.title.trim(),
		status: targetStatus
	};

	const eventPayload = buildEventUpdatePayload(nextEventDetails);
	if (!eventPayload.event_start) {
		throw new Error('Event start date and time are invalid.');
	}

	const updatedEventRes = await api.updateEvent(eventId, eventPayload, apiOptions);
	const updatedEventRecord = updatedEventRes?.data ?? updatedEventRes ?? null;

	/** @type {Map<string, string>} */
	const localToRemoteOppId = new Map();
	const keptOpportunityIds = new Set();
	const nextOpportunities = [];

	// 1. Update existing opportunities in place & create newly added opportunities, reconciling shifts per role
	for (const opportunity of opportunities) {
		const localOppId = String(opportunity.id);
		const isPersistedOpp = persistedSnapshot.opportunities.has(localOppId);
		const oppPayload = buildOpportunityPayload(
			{
				...opportunity,
				title: opportunity.title.trim(),
				opportunityType: opportunity.opportunityType || 'other',
				locationName: opportunity.locationName || nextEventDetails.locationName || '',
				locationNotes: opportunity.locationNotes || nextEventDetails.locationAddress || ''
			},
			isPersistedOpp ? undefined : eventId
		);

		let remoteOppId = localOppId;
		if (isPersistedOpp) {
			await api.updateOpportunity(localOppId, oppPayload, apiOptions);
			keptOpportunityIds.add(localOppId);
		} else {
			const createdRes = await api.createOpportunity(oppPayload, apiOptions);
			const createdOpp = createdRes?.data ?? createdRes;
			if (!createdOpp?.id) {
				throw new Error(`Unable to save role “${opportunity.title}”.`);
			}
			remoteOppId = String(createdOpp.id);
		}
		localToRemoteOppId.set(localOppId, remoteOppId);

		const persistedShiftIds = isPersistedOpp
			? (persistedSnapshot.opportunities.get(localOppId)?.shiftIds ?? new Set())
			: new Set();
		const keptShiftIds = new Set();
		const nextShifts = [];

		for (const shift of opportunity.shifts ?? []) {
			const localShiftId = String(shift.id);
			const isPersistedShift = persistedShiftIds.has(localShiftId);
			const windowValues = normalizeShiftTimes(
				shift,
				isPersistedShift ? nextEventDetails.eventStart : '',
				isPersistedShift ? nextEventDetails.eventEnd : ''
			);
			if (!windowValues) {
				// Unpersisted empty shift placeholder with no start/end entered
				continue;
			}

			const shiftPayload = buildShiftPayload(
				{
					...shift,
					startsAt: windowValues.startsAt,
					endsAt: windowValues.endsAt,
					timezone: shift.timezone || nextEventDetails.timezone || 'UTC',
					locationName:
						shift.locationName || opportunity.locationName || nextEventDetails.locationName || '',
					locationAddress: shift.locationAddress || nextEventDetails.locationAddress || ''
				},
				isPersistedShift ? undefined : remoteOppId
			);

			if (!shiftPayload.starts_at) {
				continue;
			}

			if (isPersistedShift) {
				await api.updateShift(localShiftId, shiftPayload, apiOptions);
				keptShiftIds.add(localShiftId);
				nextShifts.push({
					...shift,
					id: localShiftId,
					startsAt: windowValues.startsAt,
					endsAt: windowValues.endsAt
				});
			} else {
				const createdShiftRes = await api.createShift(shiftPayload, apiOptions);
				const createdShift = createdShiftRes?.data ?? createdShiftRes;
				if (!createdShift?.id) {
					throw new Error('Unable to save shift.');
				}
				nextShifts.push({
					...shift,
					id: String(createdShift.id),
					startsAt: windowValues.startsAt,
					endsAt: windowValues.endsAt
				});
			}
		}

		// Delete persisted shifts removed from this kept opportunity
		for (const oldShiftId of persistedShiftIds) {
			if (!keptShiftIds.has(oldShiftId)) {
				await api.deleteShift(oldShiftId, apiOptions);
			}
		}

		nextOpportunities.push({
			...opportunity,
			id: remoteOppId,
			title: opportunity.title.trim(),
			shifts: nextShifts
		});
	}

	// 2. Reconcile custom questions BEFORE deleting removed opportunities
	//    so questions detached from a removed role update opportunity_id = null instead of cascading delete.
	const currentQuestionIds = new Set(
		customQuestions
			.filter((q) => q?.id && persistedSnapshot.questions.has(String(q.id)))
			.map((q) => String(q.id))
	);

	// Delete removed questions first to free up (event_id, field_key) unique slots
	for (const oldQuestionId of persistedSnapshot.questions) {
		if (!currentQuestionIds.has(oldQuestionId)) {
			await api.deleteQuestion(oldQuestionId, apiOptions);
		}
	}

	const uniqueFieldKeys = buildUniqueFieldKeys(customQuestions);
	const nextQuestions = [];
	for (let index = 0; index < customQuestions.length; index += 1) {
		const question = customQuestions[index];
		const localQId = String(question.id);
		const isPersistedQuestion = persistedSnapshot.questions.has(localQId);
		const mappedOppId = question.opportunityId
			? (localToRemoteOppId.get(String(question.opportunityId)) ?? null)
			: null;
		const fieldKey = uniqueFieldKeys[index];

		const questionPayload = buildQuestionPayload(
			{
				...question,
				label: question.label.trim(),
				opportunityId: mappedOppId,
				fieldKey,
				position: index
			},
			isPersistedQuestion ? undefined : eventId
		);

		if (isPersistedQuestion) {
			await api.updateQuestion(localQId, questionPayload, apiOptions);
			nextQuestions.push({
				...question,
				id: localQId,
				label: question.label.trim(),
				opportunityId: mappedOppId ?? '',
				fieldKey,
				position: index
			});
		} else {
			const createdQRes = await api.createQuestion(questionPayload, apiOptions);
			const createdQ = createdQRes?.data ?? createdQRes;
			if (!createdQ?.id) {
				throw new Error(`Unable to save question “${question.label}”.`);
			}
			nextQuestions.push({
				...question,
				id: String(createdQ.id),
				label: question.label.trim(),
				opportunityId: mappedOppId ?? '',
				fieldKey,
				position: index
			});
		}
	}

	// 3. Delete removed persisted opportunities now that detached questions have been updated
	for (const oldOppId of persistedSnapshot.opportunities.keys()) {
		if (!keptOpportunityIds.has(oldOppId)) {
			await api.deleteOpportunity(oldOppId, apiOptions);
		}
	}

	// 4. Reconcile scheduled emails (preserving sent history / immediate emails untouched)
	const preservedHistoryEmails = eventEmails.filter((email) => isSentOrImmediateEmail(email));
	const editableEmails = eventEmails.filter((email) => email && !isSentOrImmediateEmail(email));

	const keptEmailIds = new Set(
		editableEmails
			.filter((email) => email?.id && persistedSnapshot.emails.has(String(email.id)))
			.map((email) => String(email.id))
	);

	for (const oldEmailId of persistedSnapshot.emails) {
		if (!keptEmailIds.has(oldEmailId)) {
			await api.deleteEmail(oldEmailId, apiOptions);
		}
	}

	const nextEditableEmails = [];
	for (const email of editableEmails) {
		const localEmailId = String(email.id);
		const isPersistedEmail = persistedSnapshot.emails.has(localEmailId);
		if (!isPersistedEmail && !email.subject?.trim() && !email.body?.trim()) {
			continue;
		}

		const emailPayload = buildEmailPayload(email, isPersistedEmail ? undefined : eventId);
		if (isPersistedEmail) {
			await api.updateEmail(localEmailId, emailPayload, apiOptions);
			nextEditableEmails.push({
				...email,
				id: localEmailId,
				emailType: emailPayload.email_type
			});
		} else {
			const createdEmailRes = await api.createEmail(emailPayload, apiOptions);
			const createdEmail = createdEmailRes?.data ?? createdEmailRes;
			if (!createdEmail?.id) {
				throw new Error('Unable to save scheduled email.');
			}
			nextEditableEmails.push({
				...email,
				id: String(createdEmail.id),
				emailType: emailPayload.email_type
			});
		}
	}

	const nextEmails = [...nextEditableEmails, ...preservedHistoryEmails];
	const nextPersistedSnapshot = createPersistedSnapshot({
		opportunities: nextOpportunities,
		customQuestions: nextQuestions,
		eventEmails: nextEmails
	});

	return {
		eventRecord: updatedEventRecord,
		eventDetails: nextEventDetails,
		opportunities: nextOpportunities,
		customQuestions: nextQuestions,
		eventEmails: nextEmails,
		persistedSnapshot: nextPersistedSnapshot
	};
}
