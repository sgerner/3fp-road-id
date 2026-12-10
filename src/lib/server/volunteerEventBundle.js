import { error } from '@sveltejs/kit';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient.js';
import { isOccupyingShiftStatus, normalizeShiftStatus } from '#lib/volunteer/signup-rules.js';

const ID_BATCH_SIZE = 20;
const SHIFT_PAGE_SIZE = 500;
const SERVICE_SHIFT_COUNT_PAGE_SIZE = 1000;
const MAX_SHIFT_OFFSET = 10_000;
const DEFAULT_MAX_SHIFT_PAGES = 200;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INTEGER_PATTERN = /^\d+$/;

/** @type {WeakSet<object>} */
const INCOMPLETE_PAGINATION_ERRORS = new WeakSet();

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
 * Extracts unique UUID `user_id` values from signup volunteer user fields.
 *
 * @param {any[]} signups
 * @returns {string[]}
 */
function extractVolunteerUserIds(signups) {
	if (!Array.isArray(signups) || signups.length === 0) return [];
	/** @type {Set<string>} */
	const userIds = new Set();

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
			if (!normalized || !UUID_PATTERN.test(normalized)) continue;
			userIds.add(normalized);
		}
	}

	return Array.from(userIds);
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
 * @param {any} payload
 * @returns {number | null}
 */
function extractExactCount(payload) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
	const rawCount = payload.count;
	return typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 0
		? rawCount
		: null;
}

/**
 * Marks an error as a later-page, partial-batch, concurrent-movement, or capped-pagination
 * failure so callers never treat it as an empty optional resource or return partial rows as complete.
 *
 * @param {unknown} err
 * @returns {unknown}
 */
function markIncompletePaginationError(err) {
	if (err && typeof err === 'object') {
		INCOMPLETE_PAGINATION_ERRORS.add(err);
		if (Object.isExtensible(err)) {
			try {
				const mutable = /** @type {Record<string, any>} */ (err);
				mutable.incomplete = true;
				mutable.isLaterPageFailure = true;
			} catch {
				// Ignore non-writable error fields; WeakSet tracking remains authoritative.
			}
		}
	}
	return err;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isIncompletePaginationError(err) {
	if (!err || typeof err !== 'object') return false;
	if (INCOMPLETE_PAGINATION_ERRORS.has(err)) return true;
	const candidate = /** @type {Record<string, any>} */ (err);
	return candidate.incomplete === true || candidate.isLaterPageFailure === true;
}

/**
 * @param {'sveltekit' | 'warn' | 'throw'} errorMode
 * @param {string} message
 * @param {number} [status]
 * @returns {never}
 */
function throwIncompletePaginationError(errorMode, message, status = 502) {
	if (errorMode === 'sveltekit') {
		/** @type {unknown} */
		let httpErr;
		try {
			throw error(status, message);
		} catch (caught) {
			httpErr = caught;
		}
		throw markIncompletePaginationError(httpErr);
	}
	/** @type {Error & { status?: number, incomplete?: boolean, isLaterPageFailure?: boolean }} */
	const paginationError = new Error(message);
	paginationError.status = status;
	throw markIncompletePaginationError(paginationError);
}

/**
 * @typedef {{
 *   errorMode: 'sveltekit' | 'warn' | 'throw',
 *   allowForbiddenEmpty?: boolean,
 *   allowAllErrorsEmpty?: boolean,
 *   disallowWarnEmpty?: boolean
 * }} BundleErrorSelectionConfig
 */

/**
 * @param {unknown} err
 * @param {BundleErrorSelectionConfig} config
 * @returns {boolean}
 */
function isIgnorableEmptyBundleError(
	err,
	{ errorMode, allowForbiddenEmpty = false, allowAllErrorsEmpty = false, disallowWarnEmpty = false }
) {
	if (isIncompletePaginationError(err)) return false;
	const errStatus = Number(/** @type {any} */ (err)?.status);
	if (allowAllErrorsEmpty) return true;
	if (errorMode === 'sveltekit') {
		return allowForbiddenEmpty && errStatus === 403;
	}
	if (errorMode === 'warn') {
		if (disallowWarnEmpty) return false;
		return errStatus === 403 || errStatus === 404;
	}
	return false;
}

/**
 * Ranks rejected chunk/task errors so an earlier optional 403/404 response
 * never masks a later incomplete-pagination error or server failure.
 *
 * @param {unknown} err
 * @param {BundleErrorSelectionConfig} config
 * @returns {number}
 */
function getBundleErrorPriority(err, config) {
	const incomplete = isIncompletePaginationError(err);
	const rawStatus = Number(/** @type {any} */ (err)?.status);
	const hasHttpStatus = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599;
	const isServerOrRuntimeError = !hasHttpStatus || rawStatus >= 500;

	if (incomplete && isServerOrRuntimeError) return 5;
	if (incomplete) return 4;
	if (isIgnorableEmptyBundleError(err, config)) {
		return rawStatus === 403 ? 0 : 1;
	}
	if (isServerOrRuntimeError) return 3;
	return 2;
}

/**
 * @param {unknown[]} reasons
 * @param {BundleErrorSelectionConfig} config
 * @returns {unknown}
 */
function selectMostSubstantiveBundleError(reasons, config) {
	let chosen = reasons[0];
	let chosenPriority = getBundleErrorPriority(chosen, config);
	for (let index = 1; index < reasons.length; index += 1) {
		const candidate = reasons[index];
		const candidatePriority = getBundleErrorPriority(candidate, config);
		if (candidatePriority > chosenPriority) {
			chosen = candidate;
			chosenPriority = candidatePriority;
		}
	}
	return chosen;
}

/**
 * Executes chunked batch loaders, preserves the most substantive rejection across failed
 * chunks, and marks partial failures (where at least one chunk succeeded while another
 * failed) as incomplete rather than treating them as an empty optional resource.
 *
 * @template T
 * @param {T[][]} batches
 * @param {(batch: T[], index: number) => Promise<any[]>} runBatch
 * @param {BundleErrorSelectionConfig} [config]
 * @returns {Promise<any[]>}
 */
async function runBatchedQueries(batches, runBatch, config = { errorMode: 'sveltekit' }) {
	const settled = await Promise.allSettled(batches.map((batch, index) => runBatch(batch, index)));
	const anyFulfilled = settled.some((entry) => entry.status === 'fulfilled');
	/** @type {unknown[]} */
	const rejectedReasons = [];
	for (const entry of settled) {
		if (entry.status === 'rejected') {
			rejectedReasons.push(entry.reason);
		}
	}
	if (rejectedReasons.length > 0) {
		const chosenReason = selectMostSubstantiveBundleError(rejectedReasons, config);
		if (anyFulfilled && batches.length > 1) {
			throw markIncompletePaginationError(chosenReason);
		}
		throw chosenReason;
	}
	return settled.flatMap((entry) => (entry.status === 'fulfilled' ? entry.value : []));
}

/**
 * Settles parallel bundle tasks and rethrows the highest-priority rejection if any task fails.
 * Every task passed here has already applied its own `runBundleQuery` empty-resource rules, so
 * any rejection reaching this point is substantive and never treated as an ignorable 403/404.
 *
 * @template {readonly Promise<any>[]} T
 * @param {[...T]} tasks
 * @returns {Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>}
 */
async function settleParallelBundleTasks(tasks) {
	const settled = await Promise.allSettled(tasks);
	/** @type {unknown[]} */
	const rejectedReasons = [];
	/** @type {any[]} */
	const values = [];
	for (const entry of settled) {
		if (entry.status === 'rejected') {
			rejectedReasons.push(entry.reason);
		} else {
			values.push(entry.value);
		}
	}
	if (rejectedReasons.length > 0) {
		throw selectMostSubstantiveBundleError(rejectedReasons, { errorMode: 'throw' });
	}
	return /** @type {{ -readonly [P in keyof T]: Awaited<T[P]> }} */ (values);
}

/**
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} resource
 * @param {Record<string, any>} params
 * @param {'sveltekit' | 'warn' | 'throw'} errorMode
 * @returns {Promise<{ rows: any[], count: number | null }>}
 */
async function fetchResourcePage(fetchImpl, resource, params, errorMode) {
	const qs = buildQuery(params);
	const response = await fetchImpl(`/api/v1/${resource}${qs}`);
	const payload = await parseResponsePayload(response);

	if (!response.ok) {
		const status = response.status || 500;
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

	return {
		rows: normalizeRows(payload),
		count: extractExactCount(payload)
	};
}

/**
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} resource
 * @param {Record<string, any>} params
 * @param {'sveltekit' | 'warn' | 'throw'} errorMode
 * @returns {Promise<any[]>}
 */
async function fetchResourceRows(fetchImpl, resource, params, errorMode) {
	const { rows } = await fetchResourcePage(fetchImpl, resource, params, errorMode);
	return rows;
}

/**
 * @param {() => Promise<any[]>} loader
 * @param {{
 *   errorMode: 'sveltekit' | 'warn' | 'throw',
 *   allowForbiddenEmpty?: boolean,
 *   allowAllErrorsEmpty?: boolean,
 *   disallowWarnEmpty?: boolean,
 *   warnMessage: string
 * }} config
 * @returns {Promise<any[]>}
 */
async function runBundleQuery(
	loader,
	{
		errorMode,
		allowForbiddenEmpty = false,
		allowAllErrorsEmpty = false,
		disallowWarnEmpty = false,
		warnMessage
	}
) {
	try {
		return await loader();
	} catch (err) {
		const incompleteFailure = isIncompletePaginationError(err);
		const errStatus = /** @type {any} */ (err)?.status;

		if (allowAllErrorsEmpty && !incompleteFailure) {
			if (errorMode === 'warn' && errStatus !== 403 && errStatus !== 404) {
				console.warn(warnMessage, err);
			}
			return [];
		}

		if (errorMode === 'sveltekit') {
			if (!incompleteFailure && allowForbiddenEmpty && errStatus === 403) {
				return [];
			}
			throw err;
		}

		if (errorMode === 'warn') {
			if (incompleteFailure || disallowWarnEmpty) {
				console.warn(warnMessage, err);
				throw err;
			}
			if (errStatus === 403 || errStatus === 404) {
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
 * Compares shift IDs matching PostgreSQL UUID ordering when both values are UUIDs,
 * falling back to canonical string comparison for synthetic test IDs.
 *
 * @param {string} leftId
 * @param {string} rightId
 * @returns {number}
 */
function compareShiftCursorIds(leftId, rightId) {
	if (POSITIVE_INTEGER_PATTERN.test(leftId) && POSITIVE_INTEGER_PATTERN.test(rightId)) {
		const leftNum = BigInt(leftId);
		const rightNum = BigInt(rightId);
		if (leftNum < rightNum) return -1;
		if (leftNum > rightNum) return 1;
		return 0;
	}
	const bothUuids = UUID_PATTERN.test(leftId) && UUID_PATTERN.test(rightId);
	const normalizedLeft = bothUuids ? leftId.toLowerCase() : leftId;
	const normalizedRight = bothUuids ? rightId.toLowerCase() : rightId;
	if (normalizedLeft < normalizedRight) return -1;
	if (normalizedLeft > normalizedRight) return 1;
	return 0;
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
	return compareShiftCursorIds(idA, idB);
}

/**
 * Pages through `/api/v1/volunteer-opportunity-shifts` for a single opportunity ID batch
 * using immutable primary-key `id.asc` keyset cursors (`id=gt.<lastId>`) with exact-count
 * consistency verification (and bounded offset fallback when synthetic mock rows omit `id`).
 *
 * Paging by immutable `id` ensures a shift rescheduled (`starts_at` / `ends_at` updated)
 * while pages are being fetched never moves behind the cursor, while `count=exact` and
 * cursor advancement checks detect concurrent row additions, deletions, or cursor movement
 * across pages and raise an explicit incomplete error instead of omitting shifts.
 *
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string[]} batch
 * @param {'sveltekit' | 'warn' | 'throw'} errorMode
 * @param {number} maxShiftPages
 * @returns {Promise<Record<string, any>[]>}
 */
async function fetchOpportunityShiftBatch(fetchImpl, batch, errorMode, maxShiftPages) {
	/** @type {Record<string, any>[]} */
	const collected = [];
	/** @type {Set<string>} */
	const seenShiftIds = new Set();
	/** @type {string | null} */
	let cursorId = null;
	let fallbackOffset = 0;
	/** @type {number | null} */
	let expectedTotalRows = null;
	/** @type {number | null} */
	let expectedRemainingRows = null;

	for (let pageIndex = 0; pageIndex < maxShiftPages; pageIndex += 1) {
		const useExactCount = pageIndex === 0 || cursorId !== null;
		/** @type {any[]} */
		let pageRows;
		/** @type {number | null} */
		let pageCount = null;
		try {
			const pageResult = await fetchResourcePage(
				fetchImpl,
				'volunteer-opportunity-shifts',
				{
					opportunity_id: `in.(${batch.join(',')})`,
					...(cursorId ? { id: `gt.${cursorId}` } : {}),
					order: 'id.asc',
					limit: SHIFT_PAGE_SIZE,
					offset: cursorId ? 0 : fallbackOffset,
					...(useExactCount ? { count: 'exact' } : {})
				},
				errorMode
			);
			pageRows = pageResult.rows;
			pageCount = pageResult.count;
		} catch (err) {
			if (pageIndex > 0) {
				throw markIncompletePaginationError(err);
			}
			throw err;
		}

		if (pageIndex === 0) {
			if (pageCount !== null) {
				if (
					pageCount < pageRows.length ||
					(pageRows.length < SHIFT_PAGE_SIZE && pageCount !== pageRows.length)
				) {
					throwIncompletePaginationError(
						errorMode,
						'Volunteer opportunity shift count did not match returned rows; results are incomplete.'
					);
				}
				expectedTotalRows = pageCount;
				expectedRemainingRows = Math.max(0, pageCount - pageRows.length);
			}
		} else if (cursorId !== null && expectedRemainingRows !== null) {
			if (
				pageCount === null ||
				pageCount !== expectedRemainingRows ||
				pageCount < pageRows.length ||
				(pageRows.length < SHIFT_PAGE_SIZE && pageCount !== pageRows.length)
			) {
				throwIncompletePaginationError(
					errorMode,
					'Volunteer opportunity shift pagination detected concurrent shift movement; results are incomplete.'
				);
			}
			expectedRemainingRows = Math.max(0, pageCount - pageRows.length);
		} else if (cursorId === null && expectedTotalRows !== null && pageCount !== null) {
			if (pageCount !== expectedTotalRows) {
				throwIncompletePaginationError(
					errorMode,
					'Volunteer opportunity shift pagination detected concurrent shift movement; results are incomplete.'
				);
			}
		}

		let addedInPage = 0;
		for (const row of pageRows) {
			if (!row || typeof row !== 'object') continue;
			const rawId = row.id;
			const idKey =
				rawId !== null && rawId !== undefined && String(rawId).trim() !== ''
					? String(rawId).trim()
					: null;
			if (idKey) {
				if (pageIndex > 0 && cursorId !== null && compareShiftCursorIds(idKey, cursorId) <= 0) {
					throwIncompletePaginationError(
						errorMode,
						'Volunteer opportunity shift pagination encountered a non-advancing shift cursor; results are incomplete.'
					);
				}
				if (seenShiftIds.has(idKey)) {
					if (pageIndex > 0) {
						throwIncompletePaginationError(
							errorMode,
							'Volunteer opportunity shift pagination stalled on a repeated page; results are incomplete.'
						);
					}
					continue;
				}
				seenShiftIds.add(idKey);
			}
			collected.push(row);
			addedInPage += 1;
		}

		if (pageRows.length < SHIFT_PAGE_SIZE) {
			if (pageIndex > 0 && expectedTotalRows !== null) {
				// A new ID behind the cursor is absent from all subsequent page counts.
				const finalCount = await fetchResourcePage(
					fetchImpl,
					'volunteer-opportunity-shifts',
					{
						opportunity_id: `in.(${batch.join(',')})`,
						select: 'id',
						limit: 1,
						count: 'exact'
					},
					errorMode
				).catch((err) => {
					throw markIncompletePaginationError(err);
				});
				if (collected.length !== expectedTotalRows || finalCount.count !== expectedTotalRows) {
					throwIncompletePaginationError(
						errorMode,
						'Volunteer opportunity shift pagination detected concurrent shift movement; results are incomplete.'
					);
				}
			}
			return collected;
		}

		if (addedInPage === 0) {
			throwIncompletePaginationError(
				errorMode,
				'Volunteer opportunity shift pagination stalled on a repeated page; results are incomplete.'
			);
		}

		if (pageIndex + 1 >= maxShiftPages) {
			throwIncompletePaginationError(
				errorMode,
				`Volunteer opportunity shift pagination exceeded the ${maxShiftPages}-page safety cap; results are incomplete.`
			);
		}

		const lastRow = pageRows[pageRows.length - 1];
		const rawLastId = lastRow?.id;
		const nextCursorId =
			rawLastId !== null && rawLastId !== undefined ? String(rawLastId).trim() : '';

		if (nextCursorId) {
			if (cursorId !== null && compareShiftCursorIds(nextCursorId, cursorId) <= 0) {
				throwIncompletePaginationError(
					errorMode,
					'Volunteer opportunity shift pagination cursor did not advance; results are incomplete.'
				);
			}
			cursorId = nextCursorId;
			fallbackOffset = 0;
			continue;
		}

		if (cursorId !== null || fallbackOffset + SHIFT_PAGE_SIZE > MAX_SHIFT_OFFSET) {
			throwIncompletePaginationError(
				errorMode,
				`Volunteer opportunity shift pagination cannot advance past offset ${MAX_SHIFT_OFFSET} without shift id cursor fields; results are incomplete.`
			);
		}

		fallbackOffset += SHIFT_PAGE_SIZE;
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
 *   errorMode?: 'sveltekit' | 'warn' | 'throw',
 *   maxShiftPages?: number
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
	const maxShiftPages =
		Number.isInteger(options.maxShiftPages) && /** @type {number} */ (options.maxShiftPages) > 0
			? /** @type {number} */ (options.maxShiftPages)
			: DEFAULT_MAX_SHIFT_PAGES;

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
			const shiftErrorConfig = {
				errorMode,
				disallowWarnEmpty: true
			};
			shiftRows = await runBundleQuery(
				() =>
					runBatchedQueries(
						batches,
						(batch) => fetchOpportunityShiftBatch(fetch, batch, errorMode, maxShiftPages),
						shiftErrorConfig
					),
				{
					...shiftErrorConfig,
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

		const volunteerUserIds = extractVolunteerUserIds(signups);
		const userProfileBatches = chunkIds(volunteerUserIds, ID_BATCH_SIZE);

		const optionalSignupChildConfig = {
			errorMode,
			allowForbiddenEmpty: true
		};

		const [signupShifts, signupResponses, profiles] = await settleParallelBundleTasks([
			signupBatches.length > 0
				? runBundleQuery(
						() =>
							runBatchedQueries(
								signupBatches,
								(batch) =>
									fetchResourceRows(
										fetch,
										'volunteer-signup-shifts',
										{
											signup_id: `in.(${batch.join(',')})`
										},
										errorMode
									),
								optionalSignupChildConfig
							),
						{
							...optionalSignupChildConfig,
							warnMessage: 'Unable to load volunteer signup shifts'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([])),
			signupBatches.length > 0
				? runBundleQuery(
						() =>
							runBatchedQueries(
								signupBatches,
								(batch) =>
									fetchResourceRows(
										fetch,
										'volunteer-signup-responses',
										{
											signup_id: `in.(${batch.join(',')})`,
											...(signupResponsesOrder ? { order: signupResponsesOrder } : {})
										},
										errorMode
									),
								optionalSignupChildConfig
							),
						{
							...optionalSignupChildConfig,
							warnMessage: 'Unable to load volunteer signup responses'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([])),
			userProfileBatches.length > 0
				? runBundleQuery(
						() =>
							runBatchedQueries(
								userProfileBatches,
								(batch) =>
									fetchResourceRows(
										fetch,
										'profiles',
										{
											user_id: `in.(${batch.join(',')})`,
											select: VOLUNTEER_PROFILE_COLUMNS
										},
										errorMode
									),
								optionalSignupChildConfig
							),
						{
							...optionalSignupChildConfig,
							warnMessage: 'Unable to load volunteer profiles'
						}
					)
				: Promise.resolve(/** @type {Record<string, any>[]} */ ([]))
		]);

		return {
			signups,
			signupShifts,
			signupResponses,
			profiles
		};
	};

	const [opportunities, customQuestions, eventEmails, signupGraph] =
		await settleParallelBundleTasks([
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
 * @param {Record<string, { approved: number, waitlisted: number }>} counts
 * @param {Record<string, any> | null | undefined} row
 */
function accumulateShiftSignupCount(counts, row) {
	const rawShiftId = row?.shift_id ?? row?.volunteer_shift_id ?? row?.shiftId;
	if (rawShiftId === null || rawShiftId === undefined || rawShiftId === '') return;
	const shiftId = String(rawShiftId);
	if (!counts[shiftId]) {
		counts[shiftId] = { approved: 0, waitlisted: 0 };
	}
	if (row?.cancelled_at ?? row?.cancelledAt) {
		return;
	}
	const status = normalizeShiftStatus(row?.status);
	if (isOccupyingShiftStatus(status)) {
		counts[shiftId].approved += 1;
	} else if (status === 'waitlisted') {
		counts[shiftId].waitlisted += 1;
	}
}

/**
 * Aggregates shift-level occupied (`approved`) and `waitlisted` counts from signup-shift rows,
 * matching `signup-rules.js` and the PostgreSQL capacity trigger by counting non-cancelled
 * `approved`, `confirmed`, and `checked_in` rows as `approved`.
 *
 * @param {any[]} rows
 * @returns {Record<string, { approved: number, waitlisted: number }>}
 */
function aggregateShiftSignupCounts(rows) {
	/** @type {Record<string, { approved: number, waitlisted: number }>} */
	const counts = {};
	if (!Array.isArray(rows)) return counts;
	for (const row of rows) {
		accumulateShiftSignupCount(counts, row);
	}
	return counts;
}

/**
 * Loads aggregated per-shift occupied (`approved`) and `waitlisted` counts using the
 * service-role Supabase client so published public volunteer pages reflect true shift
 * capacity even when RLS hides other volunteers' rows from anonymous or non-host visitors.
 *
 * Never returns raw signup-shift rows. Returns `null` (and logs a warning) when
 * `SUPABASE_SERVICE_ROLE_KEY` is absent or a query fails so callers degrade safely to
 * caller-scoped counts.
 *
 * @param {any[]} shiftIds
 * @param {{
 *   serviceSupabase?: any,
 *   batchSize?: number,
 *   pageSize?: number,
 *   maxPages?: number
 * }} [options]
 * @returns {Promise<Record<string, { approved: number, waitlisted: number }> | null>}
 */
export async function loadVolunteerShiftSignupCounts(
	shiftIds,
	{
		serviceSupabase,
		batchSize = ID_BATCH_SIZE,
		pageSize = SERVICE_SHIFT_COUNT_PAGE_SIZE,
		maxPages = DEFAULT_MAX_SHIFT_PAGES
	} = {}
) {
	const uniqueIds = uniqueStringIds(shiftIds);
	if (uniqueIds.length === 0) {
		return {};
	}

	const client = serviceSupabase !== undefined ? serviceSupabase : createServiceSupabaseClient();
	if (!client || typeof client.from !== 'function') {
		console.warn(
			'Unable to load aggregate volunteer shift counts: SUPABASE_SERVICE_ROLE_KEY is not configured; falling back to caller-scoped counts.'
		);
		return null;
	}

	const safeBatchSize = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : ID_BATCH_SIZE;
	const safePageSize =
		Number.isInteger(pageSize) && pageSize > 0 ? pageSize : SERVICE_SHIFT_COUNT_PAGE_SIZE;
	const safeMaxPages =
		Number.isInteger(maxPages) && maxPages > 0 ? maxPages : DEFAULT_MAX_SHIFT_PAGES;

	/** @type {Record<string, { approved: number, waitlisted: number }>} */
	const counts = {};
	const batches = chunkIds(uniqueIds, safeBatchSize);

	try {
		for (const batch of batches) {
			let finishedBatch = false;
			for (let pageIndex = 0; pageIndex < safeMaxPages; pageIndex += 1) {
				const from = pageIndex * safePageSize;
				const to = from + safePageSize - 1;
				const { data, error: queryError } = await client
					.from('volunteer_signup_shifts')
					.select('shift_id, status, cancelled_at')
					.in('shift_id', batch)
					.order('id', { ascending: true })
					.range(from, to);

				if (queryError) {
					console.warn(
						'Unable to load aggregate volunteer shift counts; falling back to caller-scoped counts.',
						queryError
					);
					return null;
				}

				const rows = Array.isArray(data) ? data : [];
				for (const row of rows) {
					accumulateShiftSignupCount(counts, row);
				}

				if (rows.length < safePageSize) {
					finishedBatch = true;
					break;
				}
			}

			if (!finishedBatch) {
				console.warn(
					'Aggregate volunteer shift count pagination reached page limit; falling back to caller-scoped counts.'
				);
				return null;
			}
		}
	} catch (err) {
		console.warn(
			'Unable to load aggregate volunteer shift counts; falling back to caller-scoped counts.',
			err
		);
		return null;
	}

	return counts;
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

	const shiftSignupCounts = aggregateShiftSignupCounts(safeSignupShifts);

	const approvalCounts = safeSignupShifts.reduce(
		(acc, shift) => {
			if (shift?.cancelled_at ?? shift?.cancelledAt) return acc;
			const status = normalizeShiftStatus(shift?.status);
			if (isOccupyingShiftStatus(status)) acc.confirmed += 1;
			if (status === 'pending') acc.pending += 1;
			return acc;
		},
		{ confirmed: 0, pending: 0 }
	);

	const userEmail = user?.email ?? profile?.email ?? null;
	const userSignups = user
		? safeSignups.filter((signup) => {
				if (!signup) return false;
				if (signup.volunteer_user_id && signup.volunteer_user_id === user.id) return true;
				return Boolean(userEmail && signup.volunteer_email && signup.volunteer_email === userEmail);
			})
		: [];

	return {
		shiftSignupCounts,
		approvalCounts,
		userSignups
	};
}
