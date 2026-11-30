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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeEntityId(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function isUuid(value) {
	return UUID_PATTERN.test(normalizeEntityId(value));
}

function isDuplicateKeyError(error) {
	if (!error) return false;
	const code = String(error?.code ?? error?.payload?.code ?? '').trim();
	if (code === '23505' || error?.status === 409) return true;
	const msg = String(error?.message ?? error?.payload?.error ?? '');
	return /duplicate key|already exists|unique constraint/i.test(msg);
}

function isAuthError(error) {
	return error?.status === 401 || error?.status === 403 || String(error?.code ?? '') === '42501';
}

async function createOrRecoverByUuid({
	candidateUuid,
	createPayload,
	updatePayload,
	createFn,
	getFn,
	updateFn,
	matchesParent,
	apiOptions
}) {
	const payloadToCreate = candidateUuid ? { id: candidateUuid, ...createPayload } : createPayload;
	try {
		return await createFn(payloadToCreate, apiOptions);
	} catch (createError) {
		if (!candidateUuid || isAuthError(createError)) {
			throw createError;
		}
		let confirmedExisting = isDuplicateKeyError(createError);
		if (!confirmedExisting && typeof getFn === 'function') {
			const existingRes = await getFn(candidateUuid, apiOptions).catch(() => null);
			const existingRow = existingRes?.data ?? existingRes ?? null;
			if (
				existingRow &&
				normalizeEntityId(existingRow.id) === candidateUuid &&
				(!matchesParent || matchesParent(existingRow))
			) {
				confirmedExisting = true;
			}
		}
		if (!confirmedExisting) {
			throw createError;
		}
		return updateFn(candidateUuid, updatePayload, apiOptions);
	}
}

function isSentOrImmediateEmail(email) {
	if (!email) return false;
	return Boolean(email.lastSentAt || email.emailType === 'immediate');
}

/**
 * Captures the persisted database IDs for opportunities, shifts, custom questions, and scheduled emails,
 * along with local-to-remote ID checkpoint maps so partial save retries remain idempotent.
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
	/** @type {Map<string, string>} */
	const opportunityIdByLocalId = new Map();
	/** @type {Map<string, string>} */
	const shiftIdByLocalId = new Map();

	for (const opp of opportunities) {
		const oppId = normalizeEntityId(opp?.id);
		if (!oppId) continue;
		opportunityIdByLocalId.set(oppId, oppId);
		/** @type {Set<string>} */
		const shiftIds = new Set();
		for (const shift of opp.shifts ?? []) {
			const shiftId = normalizeEntityId(shift?.id);
			if (!shiftId) continue;
			shiftIds.add(shiftId);
			shiftIdByLocalId.set(shiftId, shiftId);
		}
		persistedOpportunities.set(oppId, {
			id: oppId,
			title: String(opp.title ?? ''),
			shiftIds
		});
	}

	/** @type {Set<string>} */
	const persistedQuestions = new Set();
	/** @type {Map<string, string>} */
	const questionIdByLocalId = new Map();
	for (const q of customQuestions) {
		const qId = normalizeEntityId(q?.id);
		if (!qId) continue;
		persistedQuestions.add(qId);
		questionIdByLocalId.set(qId, qId);
	}

	/** @type {Set<string>} */
	const persistedEmails = new Set();
	/** @type {Map<string, string>} */
	const emailIdByLocalId = new Map();
	for (const email of eventEmails) {
		const emailId = normalizeEntityId(email?.id);
		if (!emailId || isSentOrImmediateEmail(email)) continue;
		persistedEmails.add(emailId);
		emailIdByLocalId.set(emailId, emailId);
	}

	return {
		opportunities: persistedOpportunities,
		questions: persistedQuestions,
		emails: persistedEmails,
		opportunityIdByLocalId,
		shiftIdByLocalId,
		questionIdByLocalId,
		emailIdByLocalId
	};
}

/**
 * Ensures local-to-remote ID checkpoint maps are initialized on a persistedSnapshot object.
 *
 * @param {any} persistedSnapshot
 */
function ensureSnapshotCheckpointMaps(persistedSnapshot) {
	if (!(persistedSnapshot.opportunityIdByLocalId instanceof Map)) {
		persistedSnapshot.opportunityIdByLocalId = new Map();
	}
	if (!(persistedSnapshot.shiftIdByLocalId instanceof Map)) {
		persistedSnapshot.shiftIdByLocalId = new Map();
	}
	if (!(persistedSnapshot.questionIdByLocalId instanceof Map)) {
		persistedSnapshot.questionIdByLocalId = new Map();
	}
	if (!(persistedSnapshot.emailIdByLocalId instanceof Map)) {
		persistedSnapshot.emailIdByLocalId = new Map();
	}

	for (const [oppId, oppEntry] of persistedSnapshot.opportunities?.entries?.() ?? []) {
		if (oppId && !persistedSnapshot.opportunityIdByLocalId.has(oppId)) {
			persistedSnapshot.opportunityIdByLocalId.set(oppId, oppId);
		}
		for (const shiftId of oppEntry?.shiftIds ?? []) {
			if (shiftId && !persistedSnapshot.shiftIdByLocalId.has(shiftId)) {
				persistedSnapshot.shiftIdByLocalId.set(shiftId, shiftId);
			}
		}
	}
	for (const qId of persistedSnapshot.questions ?? []) {
		if (qId && !persistedSnapshot.questionIdByLocalId.has(qId)) {
			persistedSnapshot.questionIdByLocalId.set(qId, qId);
		}
	}
	for (const emailId of persistedSnapshot.emails ?? []) {
		if (emailId && !persistedSnapshot.emailIdByLocalId.has(emailId)) {
			persistedSnapshot.emailIdByLocalId.set(emailId, emailId);
		}
	}

	return {
		opportunityIdByLocalId: persistedSnapshot.opportunityIdByLocalId,
		shiftIdByLocalId: persistedSnapshot.shiftIdByLocalId,
		questionIdByLocalId: persistedSnapshot.questionIdByLocalId,
		emailIdByLocalId: persistedSnapshot.emailIdByLocalId
	};
}

/**
 * Clones a persistedSnapshot so reactive callers receive a fresh snapshot reference on each checkpoint.
 *
 * @param {ReturnType<typeof createPersistedSnapshot>} persistedSnapshot
 * @returns {ReturnType<typeof createPersistedSnapshot>}
 */
function clonePersistedSnapshot(persistedSnapshot) {
	const maps = ensureSnapshotCheckpointMaps(persistedSnapshot);
	/** @type {Map<string, { id: string, title: string, shiftIds: Set<string> }>} */
	const opportunities = new Map();
	for (const [oppId, entry] of persistedSnapshot.opportunities.entries()) {
		opportunities.set(oppId, {
			id: entry.id,
			title: entry.title,
			shiftIds: new Set(entry.shiftIds)
		});
	}
	return {
		opportunities,
		questions: new Set(persistedSnapshot.questions),
		emails: new Set(persistedSnapshot.emails),
		opportunityIdByLocalId: new Map(maps.opportunityIdByLocalId),
		shiftIdByLocalId: new Map(maps.shiftIdByLocalId),
		questionIdByLocalId: new Map(maps.questionIdByLocalId),
		emailIdByLocalId: new Map(maps.emailIdByLocalId)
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

	const oppIdLookup = persistedSnapshot.opportunityIdByLocalId;
	const shiftIdLookup = persistedSnapshot.shiftIdByLocalId;
	const resolveOppId = (/** @type {any} */ opp, /** @type {number} */ index) => {
		const explicit = normalizeEntityId(opp?.id);
		const key = explicit || `anon-opp:${index}:${slugifyKey(opp?.title)}`;
		return oppIdLookup?.get(key) ?? explicit;
	};
	const resolveShiftId = (
		/** @type {any} */ shift,
		/** @type {string} */ oppId,
		/** @type {number} */ shiftIndex
	) => {
		const explicit = normalizeEntityId(shift?.id);
		const key =
			explicit ||
			`anon-shift:${oppId}:${shiftIndex}:${String(shift?.startsAt ?? '')}:${String(shift?.endsAt ?? '')}`;
		return shiftIdLookup?.get(key) ?? explicit;
	};

	const currentOppMap = new Map();
	(opportunities ?? []).forEach((opp, index) => {
		const resolvedId = resolveOppId(opp, index);
		if (resolvedId) {
			currentOppMap.set(resolvedId, opp);
		}
	});

	let deletedRoleCount = 0;
	let deletedShiftCount = 0;

	for (const [oppId, persistedOpp] of persistedSnapshot.opportunities.entries()) {
		const currentOpp = currentOppMap.get(oppId);
		if (!currentOpp) {
			deletedRoleCount += 1;
			deletedShiftCount += persistedOpp.shiftIds.size;
			continue;
		}
		const currentShiftIds = new Set();
		(currentOpp.shifts ?? []).forEach((shift, sIdx) => {
			const resolvedShiftId = resolveShiftId(shift, oppId, sIdx);
			if (resolvedShiftId) {
				currentShiftIds.add(resolvedShiftId);
			}
		});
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
	const hasExplicitWindow = Boolean(shift?.startsAt || shift?.endsAt);
	const startsAt = hasExplicitWindow ? shift?.startsAt || '' : fallbackStart || '';
	const endsAt = hasExplicitWindow ? shift?.endsAt || '' : fallbackEnd || '';
	if (!startsAt && !endsAt) return null;
	const resolvedStart = startsAt || endsAt;
	return {
		startsAt: resolvedStart,
		endsAt: endsAt || resolvedStart
	};
}

/**
 * @typedef {{
 *   eventRecord: any,
 *   eventDetails: Record<string, any>,
 *   status: string,
 *   opportunities: any[],
 *   customQuestions: any[],
 *   eventEmails: any[],
 *   persistedSnapshot: ReturnType<typeof createPersistedSnapshot>
 * }} VolunteerReconcileCheckpoint
 */

/**
 * Reconciles an existing volunteer event and all child opportunities, shifts, questions, and emails
 * in place by ID so existing rows keep their UUIDs (preserving volunteer signups and responses),
 * checkpointing returned IDs after every create/delete step so retries never create duplicates.
 *
 * @param {{
 *   eventId: string,
 *   eventDetails: Record<string, any>,
 *   currentStatus?: string,
 *   targetStatus: string,
 *   opportunities?: any[],
 *   customQuestions?: any[],
 *   eventEmails?: any[],
 *   persistedSnapshot?: ReturnType<typeof createPersistedSnapshot>,
 *   onCheckpoint?: (checkpoint: VolunteerReconcileCheckpoint) => void,
 *   api: {
 *     updateEvent: (id: string, body: any, options?: any) => Promise<any>,
 *     getOpportunity?: (id: string, options?: any) => Promise<any>,
 *     createOpportunity: (body: any, options?: any) => Promise<any>,
 *     updateOpportunity: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteOpportunity: (id: string, options?: any) => Promise<any>,
 *     getShift?: (id: string, options?: any) => Promise<any>,
 *     createShift: (body: any, options?: any) => Promise<any>,
 *     updateShift: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteShift: (id: string, options?: any) => Promise<any>,
 *     getQuestion?: (id: string, options?: any) => Promise<any>,
 *     createQuestion: (body: any, options?: any) => Promise<any>,
 *     updateQuestion: (id: string, body: any, options?: any) => Promise<any>,
 *     deleteQuestion: (id: string, options?: any) => Promise<any>,
 *     getEmail?: (id: string, options?: any) => Promise<any>,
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
	currentStatus,
	targetStatus,
	opportunities = [],
	customQuestions = [],
	eventEmails = [],
	persistedSnapshot = createPersistedSnapshot(),
	onCheckpoint,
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

	const maps = ensureSnapshotCheckpointMaps(persistedSnapshot);
	const normalizedTargetStatus = String(targetStatus || 'draft')
		.trim()
		.toLowerCase();
	const resolvedCurrentStatus =
		String(currentStatus || eventDetails?.status || '')
			.trim()
			.toLowerCase() || normalizedTargetStatus;
	const deferEventPublish =
		normalizedTargetStatus === 'published' && resolvedCurrentStatus !== 'published';

	/** @type {Record<string, any>} */
	const nextEventDetails = {
		...eventDetails,
		title: eventDetails.title.trim(),
		status: normalizedTargetStatus
	};

	const eventPayload = buildEventUpdatePayload(nextEventDetails);
	if (!eventPayload.event_start) {
		throw new Error('Event start date and time are invalid.');
	}

	const oppLookupKeys = opportunities.map((opp, oppIndex) => {
		const explicitId = normalizeEntityId(opp?.id);
		return explicitId || `anon-opp:${oppIndex}:${slugifyKey(opp?.title)}`;
	});

	const workingOpportunities = opportunities.map((opp, oppIndex) => {
		const explicitOppId = normalizeEntityId(opp?.id);
		const lookupOppKey = oppLookupKeys[oppIndex];
		const resolvedOppId = maps.opportunityIdByLocalId.get(lookupOppKey) ?? explicitOppId;
		return {
			...opp,
			id: resolvedOppId,
			shifts: (opp?.shifts ?? []).map((shift, shiftIndex) => {
				const explicitShiftId = normalizeEntityId(shift?.id);
				const lookupShiftKey =
					explicitShiftId ||
					(resolvedOppId
						? `anon-shift:${resolvedOppId}:${shiftIndex}:${String(shift?.startsAt ?? '')}:${String(shift?.endsAt ?? '')}`
						: '');
				const resolvedShiftId = lookupShiftKey
					? (maps.shiftIdByLocalId.get(lookupShiftKey) ?? explicitShiftId)
					: explicitShiftId;
				return {
					...shift,
					id: resolvedShiftId
				};
			})
		};
	});

	const uniqueFieldKeys = buildUniqueFieldKeys(customQuestions);
	const questionLookupKeys = customQuestions.map((question, index) => {
		const explicitQId = normalizeEntityId(question?.id);
		return explicitQId || `anon-question:${index}:${uniqueFieldKeys[index]}`;
	});

	const workingQuestions = customQuestions.map((question, index) => {
		const explicitQId = normalizeEntityId(question?.id);
		const lookupQKey = questionLookupKeys[index];
		const resolvedQId = maps.questionIdByLocalId.get(lookupQKey) ?? explicitQId;
		const rawOppId = normalizeEntityId(question?.opportunityId);
		const resolvedOppId = rawOppId
			? (maps.opportunityIdByLocalId.get(rawOppId) ?? rawOppId)
			: (question?.opportunityId ?? '');
		return {
			...question,
			id: resolvedQId,
			opportunityId: resolvedOppId
		};
	});

	const emailLookupKeys = eventEmails.map((email, idx) => {
		if (!email) return '';
		const explicitEmailId = normalizeEntityId(email.id);
		if (explicitEmailId || isSentOrImmediateEmail(email)) return explicitEmailId;
		return `anon-email:${idx}:${String(email.emailType ?? '')}:${String(email.sendOffsetMinutes ?? '')}:${slugifyKey(email.subject)}`;
	});

	const workingEmails = eventEmails.map((email, idx) => {
		if (!email) return email;
		const explicitEmailId = normalizeEntityId(email.id);
		const lookupEmailKey = emailLookupKeys[idx];
		const resolvedEmailId = lookupEmailKey
			? (maps.emailIdByLocalId.get(lookupEmailKey) ?? explicitEmailId)
			: '';
		return {
			...email,
			id: resolvedEmailId
		};
	});

	let updatedEventRecord = null;
	let checkpointedStatus = deferEventPublish ? resolvedCurrentStatus : normalizedTargetStatus;

	const emitCheckpoint = () => {
		if (typeof onCheckpoint !== 'function') return;
		onCheckpoint({
			eventRecord: updatedEventRecord,
			eventDetails: { ...nextEventDetails, status: checkpointedStatus },
			status: checkpointedStatus,
			opportunities: workingOpportunities.map((opp) => ({
				...opp,
				shifts: (opp.shifts ?? []).map((shift) => ({ ...shift }))
			})),
			customQuestions: workingQuestions.map((question) => ({ ...question })),
			eventEmails: workingEmails.map((email) => (email ? { ...email } : email)),
			persistedSnapshot: clonePersistedSnapshot(persistedSnapshot)
		});
	};

	if (!deferEventPublish) {
		const updatedEventRes = await api.updateEvent(eventId, eventPayload, apiOptions);
		updatedEventRecord = updatedEventRes?.data ?? updatedEventRes ?? null;
		checkpointedStatus = normalizedTargetStatus;
		emitCheckpoint();
	}

	/** @type {Map<string, string>} */
	const localToRemoteOppId = new Map(maps.opportunityIdByLocalId);
	const keptOpportunityIds = new Set();
	const nextOpportunities = [];

	// 1. Update existing opportunities in place & create newly added opportunities, reconciling shifts per role
	for (let oppIndex = 0; oppIndex < workingOpportunities.length; oppIndex += 1) {
		const rawOpp = opportunities[oppIndex];
		const explicitOppId = normalizeEntityId(rawOpp?.id);
		const lookupOppKey = oppLookupKeys[oppIndex];
		const opportunity = workingOpportunities[oppIndex];
		const resolvedOppId = normalizeEntityId(opportunity.id);
		const isPersistedOpp = Boolean(
			resolvedOppId && persistedSnapshot.opportunities.has(resolvedOppId)
		);
		const trimmedOppTitle = opportunity.title.trim();

		const oppPayload = buildOpportunityPayload(
			{
				...opportunity,
				title: trimmedOppTitle,
				opportunityType: opportunity.opportunityType || 'other',
				locationName: opportunity.locationName || nextEventDetails.locationName || '',
				locationNotes: opportunity.locationNotes || nextEventDetails.locationAddress || ''
			},
			isPersistedOpp ? undefined : eventId
		);

		let remoteOppId = resolvedOppId;
		if (isPersistedOpp) {
			await api.updateOpportunity(resolvedOppId, oppPayload, apiOptions);
			const existingEntry = persistedSnapshot.opportunities.get(resolvedOppId);
			if (existingEntry) {
				existingEntry.title = trimmedOppTitle;
			}
			if (lookupOppKey) maps.opportunityIdByLocalId.set(lookupOppKey, resolvedOppId);
			if (explicitOppId) maps.opportunityIdByLocalId.set(explicitOppId, resolvedOppId);
			maps.opportunityIdByLocalId.set(resolvedOppId, resolvedOppId);
			keptOpportunityIds.add(resolvedOppId);
			workingOpportunities[oppIndex] = {
				...workingOpportunities[oppIndex],
				id: resolvedOppId,
				title: trimmedOppTitle
			};
		} else {
			const candidateOppUuid = isUuid(resolvedOppId)
				? resolvedOppId
				: isUuid(explicitOppId)
					? explicitOppId
					: '';
			const oppUpdatePayload = buildOpportunityPayload(
				{
					...opportunity,
					title: trimmedOppTitle,
					opportunityType: opportunity.opportunityType || 'other',
					locationName: opportunity.locationName || nextEventDetails.locationName || '',
					locationNotes: opportunity.locationNotes || nextEventDetails.locationAddress || ''
				},
				undefined
			);
			const createdRes = await createOrRecoverByUuid({
				candidateUuid: candidateOppUuid,
				createPayload: oppPayload,
				updatePayload: oppUpdatePayload,
				createFn: api.createOpportunity,
				getFn: api.getOpportunity,
				updateFn: api.updateOpportunity,
				matchesParent: (row) => String(row?.event_id ?? row?.eventId ?? '') === String(eventId),
				apiOptions
			});
			const createdOpp = createdRes?.data ?? createdRes;
			const resolvedCreatedOppId = normalizeEntityId(createdOpp?.id) || candidateOppUuid;
			if (!resolvedCreatedOppId) {
				throw new Error(`Unable to save role “${opportunity.title}”.`);
			}
			remoteOppId = resolvedCreatedOppId;
			if (lookupOppKey) maps.opportunityIdByLocalId.set(lookupOppKey, remoteOppId);
			if (explicitOppId) maps.opportunityIdByLocalId.set(explicitOppId, remoteOppId);
			if (resolvedOppId) maps.opportunityIdByLocalId.set(resolvedOppId, remoteOppId);
			maps.opportunityIdByLocalId.set(remoteOppId, remoteOppId);
			persistedSnapshot.opportunities.set(remoteOppId, {
				id: remoteOppId,
				title: trimmedOppTitle,
				shiftIds: new Set()
			});
			keptOpportunityIds.add(remoteOppId);
			workingOpportunities[oppIndex] = {
				...workingOpportunities[oppIndex],
				id: remoteOppId,
				title: trimmedOppTitle
			};
			for (let qIdx = 0; qIdx < workingQuestions.length; qIdx += 1) {
				const qOppId = normalizeEntityId(workingQuestions[qIdx]?.opportunityId);
				if (
					qOppId &&
					(qOppId === explicitOppId || qOppId === resolvedOppId || qOppId === lookupOppKey)
				) {
					workingQuestions[qIdx] = {
						...workingQuestions[qIdx],
						opportunityId: remoteOppId
					};
				}
			}
			emitCheckpoint();
		}

		if (lookupOppKey) localToRemoteOppId.set(lookupOppKey, remoteOppId);
		if (explicitOppId) localToRemoteOppId.set(explicitOppId, remoteOppId);
		if (resolvedOppId) localToRemoteOppId.set(resolvedOppId, remoteOppId);
		localToRemoteOppId.set(remoteOppId, remoteOppId);

		const persistedShiftIds =
			persistedSnapshot.opportunities.get(remoteOppId)?.shiftIds ?? new Set();
		const keptShiftIds = new Set();
		const nextShifts = [];
		const rawShifts = rawOpp?.shifts ?? [];
		const workingShifts = workingOpportunities[oppIndex].shifts ?? [];

		for (let shiftIndex = 0; shiftIndex < workingShifts.length; shiftIndex += 1) {
			const rawShift = rawShifts[shiftIndex];
			const explicitShiftId = normalizeEntityId(rawShift?.id);
			const lookupShiftKey =
				explicitShiftId ||
				`anon-shift:${remoteOppId}:${shiftIndex}:${String(rawShift?.startsAt ?? '')}:${String(rawShift?.endsAt ?? '')}`;
			const shift = workingShifts[shiftIndex];
			const resolvedShiftId =
				normalizeEntityId(shift.id) || (maps.shiftIdByLocalId.get(lookupShiftKey) ?? '');
			const isPersistedShift = Boolean(resolvedShiftId && persistedShiftIds.has(resolvedShiftId));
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
				await api.updateShift(resolvedShiftId, shiftPayload, apiOptions);
				if (lookupShiftKey) maps.shiftIdByLocalId.set(lookupShiftKey, resolvedShiftId);
				if (explicitShiftId) maps.shiftIdByLocalId.set(explicitShiftId, resolvedShiftId);
				maps.shiftIdByLocalId.set(resolvedShiftId, resolvedShiftId);
				keptShiftIds.add(resolvedShiftId);
				const updatedShiftState = {
					...shift,
					id: resolvedShiftId,
					startsAt: windowValues.startsAt,
					endsAt: windowValues.endsAt
				};
				workingOpportunities[oppIndex].shifts[shiftIndex] = updatedShiftState;
				nextShifts.push(updatedShiftState);
			} else {
				const candidateShiftUuid = isUuid(resolvedShiftId)
					? resolvedShiftId
					: isUuid(explicitShiftId)
						? explicitShiftId
						: '';
				const shiftUpdatePayload = buildShiftPayload(
					{
						...shift,
						startsAt: windowValues.startsAt,
						endsAt: windowValues.endsAt,
						timezone: shift.timezone || nextEventDetails.timezone || 'UTC',
						locationName:
							shift.locationName || opportunity.locationName || nextEventDetails.locationName || '',
						locationAddress: shift.locationAddress || nextEventDetails.locationAddress || ''
					},
					undefined
				);
				const createdShiftRes = await createOrRecoverByUuid({
					candidateUuid: candidateShiftUuid,
					createPayload: shiftPayload,
					updatePayload: shiftUpdatePayload,
					createFn: api.createShift,
					getFn: api.getShift,
					updateFn: api.updateShift,
					matchesParent: (row) =>
						String(row?.opportunity_id ?? row?.opportunityId ?? '') === String(remoteOppId),
					apiOptions
				});
				const createdShift = createdShiftRes?.data ?? createdShiftRes;
				const remoteShiftId = normalizeEntityId(createdShift?.id) || candidateShiftUuid;
				if (!remoteShiftId) {
					throw new Error('Unable to save shift.');
				}
				if (lookupShiftKey) maps.shiftIdByLocalId.set(lookupShiftKey, remoteShiftId);
				if (explicitShiftId) maps.shiftIdByLocalId.set(explicitShiftId, remoteShiftId);
				if (resolvedShiftId) maps.shiftIdByLocalId.set(resolvedShiftId, remoteShiftId);
				maps.shiftIdByLocalId.set(remoteShiftId, remoteShiftId);
				persistedShiftIds.add(remoteShiftId);
				keptShiftIds.add(remoteShiftId);
				const createdShiftState = {
					...shift,
					id: remoteShiftId,
					startsAt: windowValues.startsAt,
					endsAt: windowValues.endsAt
				};
				workingOpportunities[oppIndex].shifts[shiftIndex] = createdShiftState;
				nextShifts.push(createdShiftState);
				emitCheckpoint();
			}
		}

		// Delete persisted shifts removed from this kept opportunity
		for (const oldShiftId of Array.from(persistedShiftIds)) {
			if (!keptShiftIds.has(oldShiftId)) {
				await api.deleteShift(oldShiftId, apiOptions);
				persistedShiftIds.delete(oldShiftId);
				emitCheckpoint();
			}
		}

		nextOpportunities.push({
			...workingOpportunities[oppIndex],
			id: remoteOppId,
			title: trimmedOppTitle,
			shifts: nextShifts
		});
	}

	// 2. Reconcile custom questions BEFORE deleting removed opportunities
	//    so questions detached from a removed role update opportunity_id = null instead of cascading delete.
	const currentQuestionIds = new Set(
		workingQuestions
			.map((q) => normalizeEntityId(q?.id))
			.filter((id) => id && persistedSnapshot.questions.has(id))
	);

	// Delete removed questions first to free up (event_id, field_key) unique slots
	for (const oldQuestionId of Array.from(persistedSnapshot.questions)) {
		if (!currentQuestionIds.has(oldQuestionId)) {
			await api.deleteQuestion(oldQuestionId, apiOptions);
			persistedSnapshot.questions.delete(oldQuestionId);
			emitCheckpoint();
		}
	}

	const nextQuestions = [];
	for (let index = 0; index < workingQuestions.length; index += 1) {
		const explicitQId = normalizeEntityId(customQuestions[index]?.id);
		const lookupQKey = questionLookupKeys[index];
		const question = workingQuestions[index];
		const resolvedQId = normalizeEntityId(question.id);
		const isPersistedQuestion = Boolean(
			resolvedQId && persistedSnapshot.questions.has(resolvedQId)
		);
		const qOppKey = normalizeEntityId(question.opportunityId);
		const candidateOppId = qOppKey ? (localToRemoteOppId.get(qOppKey) ?? null) : null;
		const mappedOppId =
			candidateOppId && keptOpportunityIds.has(candidateOppId) ? candidateOppId : null;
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
			await api.updateQuestion(resolvedQId, questionPayload, apiOptions);
			if (lookupQKey) maps.questionIdByLocalId.set(lookupQKey, resolvedQId);
			if (explicitQId) maps.questionIdByLocalId.set(explicitQId, resolvedQId);
			maps.questionIdByLocalId.set(resolvedQId, resolvedQId);
			const updatedQState = {
				...question,
				id: resolvedQId,
				label: question.label.trim(),
				opportunityId: mappedOppId ?? '',
				fieldKey,
				position: index
			};
			workingQuestions[index] = updatedQState;
			nextQuestions.push(updatedQState);
		} else {
			const candidateQId = isUuid(resolvedQId)
				? resolvedQId
				: isUuid(explicitQId)
					? explicitQId
					: '';
			const questionUpdatePayload = buildQuestionPayload(
				{
					...question,
					label: question.label.trim(),
					opportunityId: mappedOppId,
					fieldKey,
					position: index
				},
				undefined
			);
			const createdQRes = await createOrRecoverByUuid({
				candidateUuid: candidateQId,
				createPayload: questionPayload,
				updatePayload: questionUpdatePayload,
				createFn: api.createQuestion,
				getFn: api.getQuestion,
				updateFn: api.updateQuestion,
				matchesParent: (row) => String(row?.event_id ?? row?.eventId ?? '') === String(eventId),
				apiOptions
			});
			const createdQ = createdQRes?.data ?? createdQRes;
			const remoteQId = normalizeEntityId(createdQ?.id) || candidateQId;
			if (!remoteQId) {
				throw new Error(`Unable to save question “${question.label}”.`);
			}
			if (lookupQKey) maps.questionIdByLocalId.set(lookupQKey, remoteQId);
			if (explicitQId) maps.questionIdByLocalId.set(explicitQId, remoteQId);
			if (resolvedQId) maps.questionIdByLocalId.set(resolvedQId, remoteQId);
			maps.questionIdByLocalId.set(remoteQId, remoteQId);
			persistedSnapshot.questions.add(remoteQId);
			const createdQState = {
				...question,
				id: remoteQId,
				label: question.label.trim(),
				opportunityId: mappedOppId ?? '',
				fieldKey,
				position: index
			};
			workingQuestions[index] = createdQState;
			nextQuestions.push(createdQState);
			emitCheckpoint();
		}
	}

	// 3. Delete removed persisted opportunities now that detached questions have been updated
	for (const oldOppId of Array.from(persistedSnapshot.opportunities.keys())) {
		if (!keptOpportunityIds.has(oldOppId)) {
			await api.deleteOpportunity(oldOppId, apiOptions);
			persistedSnapshot.opportunities.delete(oldOppId);
			emitCheckpoint();
		}
	}

	// 4. Reconcile scheduled emails (preserving sent history / immediate emails untouched)
	const preservedHistoryEmails = workingEmails.filter((email) => isSentOrImmediateEmail(email));
	/** @type {Array<{ workingIndex: number, explicitId: string, lookupKey: string, email: any }>} */
	const editableEmailEntries = [];
	for (let idx = 0; idx < workingEmails.length; idx += 1) {
		const email = workingEmails[idx];
		if (email && !isSentOrImmediateEmail(email)) {
			editableEmailEntries.push({
				workingIndex: idx,
				explicitId: normalizeEntityId(eventEmails[idx]?.id),
				lookupKey: emailLookupKeys[idx],
				email
			});
		}
	}

	const keptEmailIds = new Set(
		editableEmailEntries
			.map(({ email }) => normalizeEntityId(email?.id))
			.filter((id) => id && persistedSnapshot.emails.has(id))
	);

	for (const oldEmailId of Array.from(persistedSnapshot.emails)) {
		if (!keptEmailIds.has(oldEmailId)) {
			await api.deleteEmail(oldEmailId, apiOptions);
			persistedSnapshot.emails.delete(oldEmailId);
			emitCheckpoint();
		}
	}

	const nextEditableEmails = [];
	for (const { workingIndex, explicitId, lookupKey, email } of editableEmailEntries) {
		const resolvedEmailId = normalizeEntityId(email.id);
		const isPersistedEmail = Boolean(
			resolvedEmailId && persistedSnapshot.emails.has(resolvedEmailId)
		);
		if (!isPersistedEmail && !email.subject?.trim() && !email.body?.trim()) {
			continue;
		}

		const emailPayload = buildEmailPayload(email, isPersistedEmail ? undefined : eventId);
		if (isPersistedEmail) {
			await api.updateEmail(resolvedEmailId, emailPayload, apiOptions);
			if (lookupKey) maps.emailIdByLocalId.set(lookupKey, resolvedEmailId);
			if (explicitId) maps.emailIdByLocalId.set(explicitId, resolvedEmailId);
			maps.emailIdByLocalId.set(resolvedEmailId, resolvedEmailId);
			const updatedEmailState = {
				...email,
				id: resolvedEmailId,
				emailType: emailPayload.email_type
			};
			workingEmails[workingIndex] = updatedEmailState;
			nextEditableEmails.push(updatedEmailState);
		} else {
			const candidateEmailUuid = isUuid(resolvedEmailId)
				? resolvedEmailId
				: isUuid(explicitId)
					? explicitId
					: '';
			const emailUpdatePayload = buildEmailPayload(email, undefined);
			const createdEmailRes = await createOrRecoverByUuid({
				candidateUuid: candidateEmailUuid,
				createPayload: emailPayload,
				updatePayload: emailUpdatePayload,
				createFn: api.createEmail,
				getFn: api.getEmail,
				updateFn: api.updateEmail,
				matchesParent: (row) => String(row?.event_id ?? row?.eventId ?? '') === String(eventId),
				apiOptions
			});
			const createdEmail = createdEmailRes?.data ?? createdEmailRes;
			const remoteEmailId = normalizeEntityId(createdEmail?.id) || candidateEmailUuid;
			if (!remoteEmailId) {
				throw new Error('Unable to save scheduled email.');
			}
			if (lookupKey) maps.emailIdByLocalId.set(lookupKey, remoteEmailId);
			if (explicitId) maps.emailIdByLocalId.set(explicitId, remoteEmailId);
			if (resolvedEmailId) maps.emailIdByLocalId.set(resolvedEmailId, remoteEmailId);
			maps.emailIdByLocalId.set(remoteEmailId, remoteEmailId);
			persistedSnapshot.emails.add(remoteEmailId);
			const createdEmailState = {
				...email,
				id: remoteEmailId,
				emailType: emailPayload.email_type
			};
			workingEmails[workingIndex] = createdEmailState;
			nextEditableEmails.push(createdEmailState);
			emitCheckpoint();
		}
	}

	if (deferEventPublish) {
		const updatedEventRes = await api.updateEvent(eventId, eventPayload, apiOptions);
		updatedEventRecord = updatedEventRes?.data ?? updatedEventRes ?? null;
		checkpointedStatus = normalizedTargetStatus;
		emitCheckpoint();
	}

	const nextEmails = [...nextEditableEmails, ...preservedHistoryEmails];
	const nextPersistedSnapshot = createPersistedSnapshot({
		opportunities: nextOpportunities,
		customQuestions: nextQuestions,
		eventEmails: nextEmails
	});

	/** @type {Set<string>} */
	const activeShiftIds = new Set();
	for (const entry of nextPersistedSnapshot.opportunities.values()) {
		for (const shiftId of entry.shiftIds) {
			activeShiftIds.add(shiftId);
		}
	}
	for (const [localId, remoteId] of maps.opportunityIdByLocalId.entries()) {
		if (localId && nextPersistedSnapshot.opportunities.has(remoteId)) {
			nextPersistedSnapshot.opportunityIdByLocalId.set(localId, remoteId);
		}
	}
	for (const [localId, remoteId] of maps.shiftIdByLocalId.entries()) {
		if (localId && activeShiftIds.has(remoteId)) {
			nextPersistedSnapshot.shiftIdByLocalId.set(localId, remoteId);
		}
	}
	for (const [localId, remoteId] of maps.questionIdByLocalId.entries()) {
		if (localId && nextPersistedSnapshot.questions.has(remoteId)) {
			nextPersistedSnapshot.questionIdByLocalId.set(localId, remoteId);
		}
	}
	for (const [localId, remoteId] of maps.emailIdByLocalId.entries()) {
		if (localId && nextPersistedSnapshot.emails.has(remoteId)) {
			nextPersistedSnapshot.emailIdByLocalId.set(localId, remoteId);
		}
	}

	return {
		eventRecord: updatedEventRecord,
		eventDetails: nextEventDetails,
		opportunities: nextOpportunities,
		customQuestions: nextQuestions,
		eventEmails: nextEmails,
		persistedSnapshot: nextPersistedSnapshot
	};
}
