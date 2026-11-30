import { error } from '@sveltejs/kit';

const ID_BATCH_SIZE = 20;
const SHIFT_PAGE_SIZE = 500;
const MAX_SHIFT_OFFSET = 10_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INTEGER_PATTERN = /^\d+$/;

const VOLUNTEER_PROFILE_COLUMNS = [
	'id',
	'user_id',
	'full_name',
	'email',
	'phone',
	'emergency_contact_name',
	'emergency_contact_phone'
].join(',');

/**
 * @template T
 * @param {T[]} values
 * @param {number} size
 * @returns {T[][]}
 */
function chunkIds(values, size = ID_BATCH_SIZE) {
	if (!Array.isArray(values) || values.length === 0 || size <= 0) return [];
	/** @type {T[][]} */
	const batches = [];
	for (let index = 0; index < values.length; index += size) {
		batches.push(values.slice(index, index + size));
	}
	return batches;
}

/**
 * @param {any[]} values
 * @returns {string[]}
 */
function uniqueStringIds(values) {
	if (!Array.isArray(values)) return [];
	/** @type {Set<string>} */
	const seen = new Set();
	for (const raw of values) {
		if (raw === null || raw === undefined) continue;
		const normalized = String(raw).trim();
		if (!normalized) continue;
		seen.add(normalized);
	}
	return Array.from(seen);
}

/**
 * @param {any} raw
 * @returns {string | null}
 */
function normalizeLegacyProfileId(raw) {
	if (typeof raw === 'number') {
		return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed || !POSITIVE_INTEGER_PATTERN.test(trimmed)) return null;
		const parsed = Number(trimmed);
		return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : null;
	}
	return null;
}

/**
 * Splits signup volunteer identifiers into UUID `user_id` values and legacy numeric `profiles.id` values.
 *
 * @param {any[]} signups
 * @returns {{ userIds: string[], legacyProfileIds: string[] }}
 */
function partitionVolunteerProfileIds(signups) {
	if (!Array.isArray(signups) || signups.length === 0) {
		return { userIds: [], legacyProfileIds: [] };
	}
	/** @type {Set<string>} */
	const userIds = new Set();
	/** @type {Set<string>} */
	const legacyProfileIds = new Set();

	for (const signup of signups) {
		if (!signup || typeof signup !== 'object') continue;

		const userCandidates = [
			signup.volunteer_user_id,
			signup.volunteerUserId,
			signup.user_id,
			signup.userId
		];
		for (const candidate of userCandidates) {
			if (candidate === null || candidate === undefined) continue;
			const normalized = String(candidate).trim();
			if (!normalized) continue;
			if (UUID_PATTERN.test(normalized)) {
				userIds.add(normalized);
				continue;
			}
			const legacyId = normalizeLegacyProfileId(candidate);
			if (legacyId) {
				legacyProfileIds.add(legacyId);
			}
		}

		const explicitProfileCandidates = [
			signup.volunteer_profile_id,
			signup.volunteerProfileId,
			signup.profile_id,
			signup.profileId
		];
		for (const candidate of explicitProfileCandidates) {
			const legacyId = normalizeLegacyProfileId(candidate);
			if (legacyId) {
				legacyProfileIds.add(legacyId);
			}
		}
	}

	return {
		userIds: Array.from(userIds),
		legacyProfileIds: Array.from(legacyProfileIds)
	};
}

/**
 * @param {any[]} rows
 * @returns {any[]}
 */
function dedupeProfiles(rows) {
	if (!Array.isArray(rows) || rows.length <= 1) {
		return Array.isArray(rows) ? rows : [];
	}
	/** @type {Set<string>} */
	const seenIds = new Set();
	/** @type {Set<string>} */
	const seenUserIds = new Set();
	/** @type {any[]} */
	const deduplicated = [];

	for (const row of rows) {
		if (!row || typeof row !== 'object') continue;
		const rawId = row.id;
		const idKey =
			rawId !== null && rawId !== undefined && String(rawId).trim() !== ''
				? String(rawId).trim()
				: null;
		const rawUserId = row.user_id ?? row.userId;
		const userIdKey =
			rawUserId !== null && rawUserId !== undefined && String(rawUserId).trim() !== ''
				? String(rawUserId).trim()
				: null;

		if ((idKey && seenIds.has(idKey)) || (userIdKey && seenUserIds.has(userIdKey))) {
			continue;
		}
		if (idKey) seenIds.add(idKey);
		if (userIdKey) seenUserIds.add(userIdKey);
		deduplicated.push(row);
	}

	return deduplicated;
}

/**
 * @param {Record<string, any> | null | undefined} params
 * @returns {string}
 */
function buildQuery(params) {
	const search = new URLSearchParams();
	if (params && typeof params === 'object') {
		for (const [key, value] of Object.entries(params)) {
			if (value === null || value === undefined) continue;
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item === null || item === undefined) continue;
					search.append(key, String(item));
				}
				continue;
			}
			search.set(key, String(value));
		}
	}
	const qs = search.toString();
	return qs ? `?${qs}` : '';
}

/**
 * @param {Response} response
 * @returns {Promise<any>}
 */
async function parseResponsePayload(response) {
	if (typeof response.text === 'function') {
		const text = await response.text();
		if (!text) return null;
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}
	if (typeof response.json === 'function') {
		try {
			return await response.json();
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * @param {any} payload
 * @returns {any[]}
 */
function normalizeRows(payload) {
	if (Array.isArray(payload)) return payload;
	if (payload === null || payload === undefined) return [];
	if (typeof payload === 'object') {
		if ('data' in payload) {
			const data = payload.data;
			if (Array.isArray(data)) return data;
			if (data === null || data === undefined) return [];
			return [data];
		}
		if (Object.keys(payload).length === 0) return [];
	}
	return [payload];
}

/**
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} resource
 * @param {Record<string, any>} params
 * @param {'sveltekit' | 'warn' | 'throw'} errorMode
 * @returns {Promise<any[]>}
 */
async function fetchResourceRows(fetchImpl, resource, params, errorMode) {
	const qs = buildQuery(params);
	const response = await fetchImpl(`/api/v1/${resource}${qs}`);
	const payload = await parseResponsePayload(response);

	if (!response.ok) {
		const status = response.status || 500;
		if (errorMode === 'warn' && (status === 403 || status === 404)) {
			return [];
		}

		const payloadError =
			payload && typeof payload === 'object' ? payload.error || payload.message : null;
		const message =
			(typeof payloadError === 'string' && payloadError) ||
			response.statusText ||
			`Failed to load ${resource}`;

		if (errorMode === 'sveltekit') {
			throw error(status, message);
		}

		/** @type {Error & { status?: number, payload?: any }} */
		const apiError = new Error(message);
		apiError.status = status;
		apiError.payload = payload;
		throw apiError;
	}

	return normalizeRows(payload);
}

/**
 * @param {() => Promise<any[]>} loader
 * @param {{
 *   errorMode: 'sveltekit' | 'warn' | 'throw',
 *   allowForbiddenEmpty?: boolean,
 *   allowBadRequestEmpty?: boolean,
 *   allowAllErrorsEmpty?: boolean,
 *   warnMessage: string
 * }} config
 * @returns {Promise<any[]>}
 */
async function runBundleQuery(
	loader,
	{
		errorMode,
		allowForbiddenEmpty = false,
		allowBadRequestEmpty = false,
		allowAllErrorsEmpty = false,
		warnMessage
	}
) {
	try {
		return await loader();
	} catch (err) {
		if (allowAllErrorsEmpty) {
			if (errorMode === 'warn' && err?.status !== 403 && err?.status !== 404) {
				console.warn(warnMessage, err);
			}
			return [];
		}

		if (errorMode === 'sveltekit') {
			if (
				(allowForbiddenEmpty && err?.status === 403) ||
				(allowBadRequestEmpty && err?.status === 400)
			) {
				return [];
			}
			throw err;
		}

		if (errorMode === 'warn') {
			if (err?.status === 403 || err?.status === 404) {
				return [];
			}
			console.warn(warnMessage, err);
			return [];
		}

		throw err;
	}
}

/**
 * @param {Record<string, any> | null | undefined} shift
 * @returns {number}
 */
function parseShiftStartTimestamp(shift) {
	const raw = shift?.starts_at ?? shift?.startsAt ?? 0;
	const timestamp = new Date(raw).getTime();
	return Number.isNaN(timestamp) ? 0 : timestamp;
}

/**
 * @param {Record<string, any> | null | undefined} a
 * @param {Record<string, any> | null | undefined} b
 * @returns {number}
 */
function compareOpportunityShifts(a, b) {
	const startDiff = parseShiftStartTimestamp(a) - parseShiftStartTimestamp(b);
	if (startDiff !== 0) return startDiff;
	const idA = a?.id === null || a?.id === undefined ? '' : String(a.id);
	const idB = b?.id === null || b?.id === undefined ? '' : String(b.id);
	if (idA < idB) return -1;
	if (idA > idB) return 1;
	return 0;
}

/**
 * Pages through `/api/v1/volunteer-opportunity-shifts` for a single opportunity ID batch
 * using stable `(starts_at, id)` ordering so `/api/v1`'s `MAX_RESULT_ROWS = 500` limit
 * never drops shifts when combined rows across batched opportunities exceed 500.
 *
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string[]} batch
 * @param {'sveltekit' | 'warn' | 'throw'} errorMode
 * @returns {Promise<Record<string, any>[]>}
 */
async function fetchOpportunityShiftBatch(fetchImpl, batch, errorMode) {
	/** @type {Record<string, any>[]} */
	const collected = [];
	/** @type {Set<string>} */
	const seenShiftIds = new Set();

	for (let offset = 0; offset <= MAX_SHIFT_OFFSET; offset += SHIFT_PAGE_SIZE) {
		const pageRows = await fetchResourceRows(
			fetchImpl,
			'volunteer-opportunity-shifts',
			{
				opportunity_id: `in.(${batch.join(',')})`,
				order: ['starts_at.asc', 'id.asc'],
				limit: SHIFT_PAGE_SIZE,
				offset
			},
			errorMode
		);

		let addedInPage = 0;
		for (const row of pageRows) {
			if (!row || typeof row !== 'object') continue;
			const rawId = row.id;
			const idKey =
				rawId !== null && rawId !== undefined && String(rawId).trim() !== ''
					? String(rawId).trim()
					: null;
			if (idKey) {
				if (seenShiftIds.has(idKey)) continue;
				seenShiftIds.add(idKey);
			}
			collected.push(row);
			addedInPage += 1;
		}

		if (pageRows.length < SHIFT_PAGE_SIZE || addedInPage === 0) {
			break;
		}
	}

	return collected;
}

/**
 * Hydrates child tables for a single volunteer event with configurable sort orders and error handling.
 *
 * @param {typeof globalThis.fetch} fetch
 * @param {string | number | null | undefined} eventId
 * @param {{
 *   includeEmails?: boolean,
 *   emailOrder?: string | null,
 *   includeSignups?: boolean,
 *   signupsOrder?: string | null,
 *   signupResponsesOrder?: string | null,
 *   errorMode?: 'sveltekit' | 'warn' | 'throw'
 * }} [options]
 * @returns {Promise<{
 *   opportunities: any[],
 *   customQuestions: any[],
 *   eventEmails: any,
 *   signups: any[],
 *   signupShifts: any[],
 *   signupResponses: any[],
 *   profiles: any[]
 * }>}
 */
export async function loadVolunteerEventBundle(fetch, eventId, options = {}) {
	const {
		emailOrder = 'created_at.desc',
		includeEmails = Boolean(options.emailOrder),
		includeSignups = true,
		signupsOrder = null,
		signupResponsesOrder = null,
		errorMode = 'sveltekit'
	} = options;

	if (eventId === null || eventId === undefined || eventId === '') {
		return {
			opportunities: [],
			customQuestions: [],
			eventEmails: [],
			signups: [],
			signupShifts: [],
			signupResponses: [],
			profiles: []
		};
	}

	const loadOpportunitiesWithShifts = async () => {
		const opportunityRows = await runBundleQuery(
			() =>
				fetchResourceRows(
					fetch,
					'volunteer-opportunities',
					{
						event_id: `eq.${eventId}`,
						order: 'title.asc'
					},
					errorMode
				),
			{
				errorMode,
				warnMessage: 'Unable to load volunteer opportunities'
			}
		);

		const opportunityIds = uniqueStringIds(opportunityRows.map((opportunity) => opportunity?.id));

		/** @type {Record<string, any>[]} */
		let shiftRows = [];
		if (opportunityIds.length > 0) {
			const batches = chunkIds(opportunityIds, ID_BATCH_SIZE);
			shiftRows = await runBundleQuery(
				async () => {
					const responses = await Promise.all(
						batches.map((batch) => fetchOpportunityShiftBatch(fetch, batch, errorMode))
					);
					return responses.flat();
				},
				{
					errorMode,
					warnMessage: 'Unable to load volunteer opportunity shifts'
				}
			);
		}

		/** @type {Map<string, Record<string, any>[]>} */
		const shiftsByOpportunity = new Map();
		for (const shift of shiftRows) {
			const rawOpportunityId =
				shift?.opportunity_id ?? shift?.opportunityId ?? shift?.volunteer_opportunity_id;
			if (rawOpportunityId === null || rawOpportunityId === undefined || rawOpportunityId === '') {
				continue;
			}
			const key = String(rawOpportunityId);
			let bucket = shiftsByOpportunity.get(key);
			if (!bucket) {
				bucket = [];
				shiftsByOpportunity.set(key, bucket);
			}
			bucket.push(shift);
		}

		for (const bucket of shiftsByOpportunity.values()) {
			bucket.sort(compareOpportunityShifts);
		}

		return opportunityRows.map((opportunity) => {
			const rawId = opportunity?.id;
			const key = rawId === null || rawId === undefined ? '' : String(rawId);
			return {
				...opportunity,
				shifts: key ? (shiftsByOpportunity.get(key) ?? []) : []
			};
		});
	};

	const loadCustomQuestions = () =>
		runBundleQuery(
			() =>
				fetchResourceRows(
					fetch,
					'volunteer-custom-questions',
					{
						event_id: `eq.${eventId}`,
						order: 'position.asc'
					},
					errorMode
				),
			{
				errorMode,
				warnMessage: 'Unable to load volunteer custom questions'
			}
		);

	const loadEventEmails = () => {
		if (!includeEmails) {
			return Promise.resolve(/** @type {Record<string, any>[]} */ ([]));
		}
		return runBundleQuery(
			() =>
				fetchResourceRows(
					fetch,
					'volunteer-event-emails',
					{
						event_id: `eq.${eventId}`,
						...(emailOrder ? { order: emailOrder } : {})
					},
					errorMode
				),
			{
				errorMode,
				allowAllErrorsEmpty: true,
				warnMessage: 'Failed to load volunteer event emails'
			}
		);
	};

	const loadSignupGraph = async () => {
		if (!includeSignups) {
			return {
				signups: /** @type {Record<string, any>[]} */ ([]),
				signupShifts: /** @type {Record<string, any>[]} */ ([]),
				signupResponses: /** @type {Record<string, any>[]} */ ([]),
				profiles: /** @type {Record<string, any>[]} */ ([])
			};
		}

		const signups = await runBundleQuery(
			() =>
				fetchResourceRows(
					fetch,
					'volunteer-signups',
					{
						event_id: `eq.${eventId}`,
						...(signupsOrder ? { order: signupsOrder } : {})
					},
					errorMode
				),
			{
				errorMode,
				allowForbiddenEmpty: true,
				warnMessage: 'Unable to load volunteer signups'
			}
		);

		const signupIds = uniqueStringIds(signups.map((signup) => signup?.id));
		const signupBatches = chunkIds(signupIds, ID_BATCH_SIZE);

		const { userIds: volunteerUserIds, legacyProfileIds } = partitionVolunteerProfileIds(signups);
		const userProfileBatches = chunkIds(volunteerUserIds, ID_BATCH_SIZE);
		const legacyProfileBatches = chunkIds(legacyProfileIds, ID_BATCH_SIZE);

		const [signupShifts, signupResponses, userProfiles, legacyProfiles] = await Promise.all([
			signupBatches.length > 0
				? runBundleQuery(
						async () => {
							const responses = await Promise.all(
								signupBatches.map((batch) =>
									fetchResourceRows(
										fetch,
										'volunteer-signup-shifts',
										{
											signup_id: `in.(${batch.join(',')})`
										},
										errorMode
									)
								)
							);
							return responses.flat();
						},
						{
							errorMode,
							allowForbiddenEmpty: true,
							warnMessage: 'Unable to load volunteer signup shifts'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([])),
			signupBatches.length > 0
				? runBundleQuery(
						async () => {
							const responses = await Promise.all(
								signupBatches.map((batch) =>
									fetchResourceRows(
										fetch,
										'volunteer-signup-responses',
										{
											signup_id: `in.(${batch.join(',')})`,
											...(signupResponsesOrder ? { order: signupResponsesOrder } : {})
										},
										errorMode
									)
								)
							);
							return responses.flat();
						},
						{
							errorMode,
							allowForbiddenEmpty: true,
							warnMessage: 'Unable to load volunteer signup responses'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([])),
			userProfileBatches.length > 0
				? runBundleQuery(
						async () => {
							const responses = await Promise.all(
								userProfileBatches.map((batch) =>
									fetchResourceRows(
										fetch,
										'profiles',
										{
											user_id: `in.(${batch.join(',')})`,
											select: VOLUNTEER_PROFILE_COLUMNS
										},
										errorMode
									)
								)
							);
							return responses.flat();
						},
						{
							errorMode,
							allowForbiddenEmpty: true,
							warnMessage: 'Unable to load volunteer profiles'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([])),
			legacyProfileBatches.length > 0
				? runBundleQuery(
						async () => {
							const responses = await Promise.all(
								legacyProfileBatches.map((batch) =>
									fetchResourceRows(
										fetch,
										'profiles',
										{
											id: `in.(${batch.join(',')})`,
											select: VOLUNTEER_PROFILE_COLUMNS
										},
										errorMode
									)
								)
							);
							return responses.flat();
						},
						{
							errorMode,
							allowForbiddenEmpty: true,
							allowBadRequestEmpty: true,
							warnMessage: 'Unable to load volunteer profiles'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([]))
		]);

		const profiles = dedupeProfiles([...userProfiles, ...legacyProfiles]);

		return {
			signups,
			signupShifts,
			signupResponses,
			profiles
		};
	};

	const [opportunities, customQuestions, eventEmails, signupGraph] = await Promise.all([
		loadOpportunitiesWithShifts(),
		loadCustomQuestions(),
		loadEventEmails(),
		loadSignupGraph()
	]);

	return {
		opportunities,
		customQuestions,
		eventEmails,
		signups: signupGraph.signups,
		signupShifts: signupGraph.signupShifts,
		signupResponses: signupGraph.signupResponses,
		profiles: signupGraph.profiles
	};
}

/**
 * Computes shift-level capacity/waitlist counters, overall approval counters, and current-user signups.
 *
 * @param {{
 *   signups?: any[],
 *   signupShifts?: any[],
 *   user?: Record<string, any> | null,
 *   profile?: Record<string, any> | null,
 *   isSponsorshipPreview?: boolean
 * }} [options]
 * @returns {{
 *   shiftSignupCounts: Record<string, { approved: number, waitlisted: number }>,
 *   approvalCounts: { confirmed: number, pending: number },
 *   userSignups: any[]
 * }}
 */
export function buildVolunteerSignupStats({
	signups = [],
	signupShifts = [],
	user = null,
	profile = null,
	isSponsorshipPreview = false
} = {}) {
	if (isSponsorshipPreview) {
		return {
			shiftSignupCounts:
				/** @type {Record<string, { approved: number, waitlisted: number }>} */ ({}),
			approvalCounts: { confirmed: 0, pending: 0 },
			userSignups: /** @type {Record<string, any>[]} */ ([])
		};
	}

	const safeSignupShifts = Array.isArray(signupShifts) ? signupShifts : [];
	const safeSignups = Array.isArray(signups) ? signups : [];

	/** @type {Record<string, { approved: number, waitlisted: number }>} */
	const shiftSignupCounts = {};
	for (const row of safeSignupShifts) {
		const shiftId = row?.shift_id ?? row?.volunteer_shift_id ?? row?.shiftId;
		if (!shiftId) continue;
		if (!shiftSignupCounts[shiftId]) {
			shiftSignupCounts[shiftId] = { approved: 0, waitlisted: 0 };
		}
		if (row.status === 'approved') {
			shiftSignupCounts[shiftId].approved += 1;
		} else if (row.status === 'waitlisted') {
			shiftSignupCounts[shiftId].waitlisted += 1;
		}
	}

	const approvalCounts = safeSignupShifts.reduce(
		(acc, shift) => {
			if (shift?.status === 'approved' || shift?.status === 'confirmed') acc.confirmed += 1;
			if (shift?.status === 'pending') acc.pending += 1;
			return acc;
		},
		{ confirmed: 0, pending: 0 }
	);

	const userEmail = user?.email ?? profile?.email ?? null;
	const legacyProfileId = normalizeLegacyProfileId(profile?.id);
	const userSignups = user
		? safeSignups.filter((signup) => {
				if (!signup) return false;
				if (signup.volunteer_user_id && signup.volunteer_user_id === user.id) return true;
				if (
					legacyProfileId &&
					normalizeLegacyProfileId(signup.volunteer_user_id) === legacyProfileId
				) {
					return true;
				}
				return Boolean(userEmail && signup.volunteer_email && signup.volunteer_email === userEmail);
			})
		: [];

	return {
		shiftSignupCounts,
		approvalCounts,
		userSignups
	};
}
