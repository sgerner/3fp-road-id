import { json } from '@sveltejs/kit';
import { canonicalizeTimezone } from '#lib/calendar/monthGrid';
import { parseCivilDateTimeParts, toZonedIso } from '#lib/calendar/zonedDateTime';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';
import { ALLOWED_API_TABLES, TABLE_PRIMARY_KEYS } from '#lib/apiConfig';
import { resolveApiV1WriteError } from '#lib/server/apiV1Errors';
import { readJsonBody } from '#lib/server/security';

/** @type {Record<string, string[]>} */
const VOLUNTEER_TIMESTAMP_COLUMNS = {
	volunteer_events: ['event_start', 'event_end', 'published_at'],
	volunteer_opportunity_shifts: ['starts_at', 'ends_at'],
	volunteer_event_emails: ['last_sent_at']
};

/**
 * @param {Record<string, any> | null | undefined} record
 * @param {string[]} fields
 */
function hasOffsetFreeCivilTimestamp(record, fields) {
	if (!record || typeof record !== 'object') return false;
	return fields.some(
		(field) => typeof record[field] === 'string' && parseCivilDateTimeParts(record[field]) !== null
	);
}

/**
 * @param {any} sbInstance
 * @param {string} opportunityId
 * @returns {Promise<string | null>}
 */
async function lookupOpportunityEventTimezone(sbInstance, opportunityId) {
	if (!opportunityId) return null;
	try {
		const { data: oppRow } = await sbInstance
			.from('volunteer_opportunities')
			.select('event_id')
			.eq('id', String(opportunityId))
			.maybeSingle();
		const eventId = oppRow?.event_id;
		if (!eventId) return null;
		const { data: eventRow } = await sbInstance
			.from('volunteer_events')
			.select('timezone')
			.eq('id', String(eventId))
			.maybeSingle();
		return canonicalizeTimezone(eventRow?.timezone);
	} catch {
		return null;
	}
}

/**
 * @param {any} sbInstance
 * @param {string} eventId
 * @returns {Promise<string | null>}
 */
async function lookupVolunteerEventTimezone(sbInstance, eventId) {
	if (!eventId) return null;
	try {
		const { data: eventRow } = await sbInstance
			.from('volunteer_events')
			.select('timezone')
			.eq('id', String(eventId))
			.maybeSingle();
		return canonicalizeTimezone(eventRow?.timezone);
	} catch {
		return null;
	}
}

/**
 * Normalize offset-free civil timestamps on a volunteer table record using row or parent event timezone.
 * Explicit UTC (`Z`) and offset (`±HH:MM`) ISO strings are preserved unchanged.
 *
 * @param {{
 *   sbInstance: any,
 *   tableName: string,
 *   record: Record<string, any>,
 *   primaryKeyColumn?: string,
 *   recordId?: string
 * }} params
 * @returns {Promise<Record<string, any>>}
 */
async function normalizeVolunteerRecordTimestamps({
	sbInstance,
	tableName,
	record,
	primaryKeyColumn = 'id',
	recordId = ''
}) {
	const fields = VOLUNTEER_TIMESTAMP_COLUMNS[tableName];
	if (!fields || !hasOffsetFreeCivilTimestamp(record, fields)) {
		return record;
	}

	let resolvedTimezone = canonicalizeTimezone(record.timezone);

	if (!resolvedTimezone) {
		if (tableName === 'volunteer_events' && recordId) {
			try {
				const { data: existingEvent } = await sbInstance
					.from('volunteer_events')
					.select('timezone')
					.eq(primaryKeyColumn, recordId)
					.maybeSingle();
				resolvedTimezone = canonicalizeTimezone(existingEvent?.timezone);
			} catch {
				resolvedTimezone = null;
			}
		} else if (tableName === 'volunteer_opportunity_shifts') {
			let opportunityId = record.opportunity_id ? String(record.opportunity_id) : '';
			if (recordId) {
				try {
					const { data: existingShift } = await sbInstance
						.from('volunteer_opportunity_shifts')
						.select('timezone, opportunity_id')
						.eq(primaryKeyColumn, recordId)
						.maybeSingle();
					resolvedTimezone = canonicalizeTimezone(existingShift?.timezone);
					if (!opportunityId && existingShift?.opportunity_id) {
						opportunityId = String(existingShift.opportunity_id);
					}
				} catch {
					resolvedTimezone = null;
				}
			}
			if (!resolvedTimezone && opportunityId) {
				resolvedTimezone = await lookupOpportunityEventTimezone(sbInstance, opportunityId);
			}
		} else if (tableName === 'volunteer_event_emails') {
			let eventId = record.event_id ? String(record.event_id) : '';
			if (!eventId && recordId) {
				try {
					const { data: existingEmail } = await sbInstance
						.from('volunteer_event_emails')
						.select('event_id')
						.eq(primaryKeyColumn, recordId)
						.maybeSingle();
					if (existingEmail?.event_id) {
						eventId = String(existingEmail.event_id);
					}
				} catch {
					eventId = '';
				}
			}
			if (eventId) {
				resolvedTimezone = await lookupVolunteerEventTimezone(sbInstance, eventId);
			}
		}
	}

	const effectiveTimezone = resolvedTimezone || 'UTC';
	const normalized = { ...record };
	for (const field of fields) {
		const rawVal = normalized[field];
		if (typeof rawVal === 'string' && parseCivilDateTimeParts(rawVal) !== null) {
			normalized[field] = toZonedIso(rawVal, effectiveTimezone);
		}
	}
	return normalized;
}

const MAX_RESULT_ROWS = 500;
const MAX_OFFSET = 10_000;
const MAX_SELECT_LENGTH = 4_000;
const MAX_FILTER_LENGTH = 2_000;
const WRITE_PROTECTED_TABLES = new Set(['group_members', 'group_owner_invites']);
const INSERT_PROTECTED_TABLES = new Set(['group_members', 'group_owner_invites', 'groups']);
const RESERVED_QUERY_PARAMETERS = new Set([
	'and',
	'columns',
	'limit',
	'offset',
	'on_conflict',
	'or',
	'order',
	'select'
]);

/** @type {any} */
const FILTER_METHODS = {
	eq: 'eq',
	neq: 'neq',
	gt: 'gt',
	gte: 'gte',
	lt: 'lt',
	lte: 'lte',
	like: 'like',
	ilike: 'ilike',
	is: 'is',
	in: 'in',
	cs: 'contains',
	cd: 'containedBy',
	ov: 'overlaps'
};

// Helper function to convert kebab-case to snake_case
/**
 * @param {any} str
 */
function kebabToSnake(str) {
	return str.replace(/-/g, '_');
}

/**
 * @param {any} event
 */
async function getSupabaseInstance(event) {
	const { accessToken, tokenPayload, verified } = await resolveVerifiedSession(event.cookies);
	let validToken = verified ? accessToken : null;

	if (accessToken && tokenPayload?.exp) {
		const now = Math.floor(Date.now() / 1000);
		// Add a 5-second buffer to prevent expiry in transit
		if (tokenPayload.exp <= now + 5) {
			validToken = null;
		}
	}

	const supabase = createRequestSupabaseClient(validToken);
	return { supabase };
}

/**
 * @param {any} event
 */
export async function GET(event) {
	const { params, url } = event;
	const { supabase: sbInstance, error: authError } = await getSupabaseInstance(event);
	if (authError) return authError;
	if (!sbInstance) return json({ error: 'Supabase client not available' }, { status: 500 });

	const pathParts = params.table.split('/');
	const urlTableNameKebab = pathParts[0];
	const tableName = kebabToSnake(urlTableNameKebab); // Convert kebab-case from URL to snake_case for DB
	const recordId = pathParts[1];
	const selectColumns = url.searchParams.get('select') || '*';
	const countOption = url.searchParams.get('count');
	const singleParam = url.searchParams.get('single');

	if (!ALLOWED_API_TABLES.includes(tableName)) {
		return json(
			{ error: `Table '${tableName}' (from URL '${urlTableNameKebab}') not accessible.` },
			{ status: 403 }
		);
	}
	if (selectColumns.length > MAX_SELECT_LENGTH) {
		return json({ error: 'The select expression is too long.' }, { status: 400 });
	}

	/** @type {any} */
	let query = sbInstance
		.from(tableName)
		.select(selectColumns, countOption ? { count: countOption } : undefined);
	if (recordId) {
		/** @type {any} */
		const pkConfig = TABLE_PRIMARY_KEYS[tableName];
		/** @type {any} */
		const primaryKeyColumn = Array.isArray(pkConfig) ? pkConfig[0] : pkConfig || 'id';
		query = query.eq(primaryKeyColumn, recordId);

		if (singleParam === 'true') {
			query = query.single();
		} else {
			query = query.maybeSingle();
		}
	} else {
		for (const [key, value] of url.searchParams) {
			if (
				key === 'select' ||
				key === 'order' ||
				key === 'limit' ||
				key === 'offset' ||
				key === 'single' ||
				key === 'count'
			)
				continue;

			if (key === 'or') {
				let orValue = value;
				if (orValue.startsWith('(') && orValue.endsWith(')')) {
					orValue = orValue.substring(1, orValue.length - 1);
				}
				if (!orValue || orValue.length > MAX_FILTER_LENGTH) {
					return json({ error: 'Invalid filter.' }, { status: 400 });
				}
				query = query.or(orValue);
				continue;
			}

			// Assuming query param keys (column names) are still snake_case
			const columnName = key; // No conversion for query param keys in this option

			const dotIndex = value.indexOf('.');
			if (dotIndex > 0) {
				const operator = value.substring(0, dotIndex);
				const filterValue = value.substring(dotIndex + 1);
				if (value.length > MAX_FILTER_LENGTH) {
					return json({ error: 'Filter value is too long.' }, { status: 400 });
				}

				if (operator === 'in') {
					if (filterValue.startsWith('(') && filterValue.endsWith(')')) {
						const inValuesRaw = filterValue.substring(1, filterValue.length - 1);
						if (inValuesRaw) {
							const inValues = inValuesRaw.split(',').slice(0, 100);
							query = query.in(columnName, inValues);
						}
					}
				} else if (Object.hasOwn(FILTER_METHODS, operator)) {
					query = query[FILTER_METHODS[operator]](columnName, filterValue);
				} else {
					query = query.eq(columnName, value);
				}
			} else {
				query = query.eq(columnName, value);
			}
		}

		const orderParams = url.searchParams.getAll('order');
		for (const clause of orderParams) {
			if (!clause) continue;
			if (clause.length > MAX_FILTER_LENGTH) {
				return json({ error: 'Invalid order expression.' }, { status: 400 });
			}
			const [column, ...modifiers] = clause.split('.');
			if (!column) continue;
			/** @type {any} */
			let ascending = true;
			/** @type {any} */
			let nullsFirst;
			/** @type {any} */
			let nullsLast;
			for (const modifier of modifiers) {
				if (modifier === 'desc') ascending = false;
				if (modifier === 'asc') ascending = true;
				if (modifier === 'nullsfirst') nullsFirst = true;
				if (modifier === 'nullslast') nullsLast = true;
			}
			query = query.order(column, {
				ascending,
				nullsFirst,
				nullsLast
			});
		}

		const limitParam = url.searchParams.get('limit');
		const offsetParam = url.searchParams.get('offset');
		const limitValue = limitParam ? Number.parseInt(limitParam, 10) : MAX_RESULT_ROWS;
		const offsetValue = offsetParam ? Number.parseInt(offsetParam, 10) : 0;
		if (
			!Number.isInteger(limitValue) ||
			!Number.isInteger(offsetValue) ||
			limitValue < 0 ||
			offsetValue < 0
		) {
			return json({ error: 'Invalid pagination.' }, { status: 400 });
		}
		/** @type {any} */
		const safeLimit = Math.min(limitValue, MAX_RESULT_ROWS);
		/** @type {any} */
		const safeOffset = Math.min(offsetValue, MAX_OFFSET);
		if (safeLimit > 0) {
			query = query.range(safeOffset, safeOffset + safeLimit - 1);
		} else {
			query = query.limit(0);
		}

		if (singleParam === 'true') {
			query = query.single();
		} else if (singleParam === 'maybe') {
			query = query.maybeSingle();
		}
	}

	const { data, error, count } = await query;

	if (error) {
		console.error('Supabase GET error:', error);
		let statusCode = 400;
		if (error.code === 'PGRST116') {
			statusCode = 404;
		}
		return json({ error: 'Unable to complete request.' }, { status: statusCode });
	}
	return json({ data, count });
}

/**
 * @param {any} event
 */
export async function POST(event) {
	const { request, params } = event;
	const { supabase: sbInstance, error: authError } = await getSupabaseInstance(event);
	if (authError) return authError;
	if (!sbInstance) return json({ error: 'Supabase client not available' }, { status: 500 });

	const urlTableNameKebab = params.table.split('/')[0];
	const tableName = kebabToSnake(urlTableNameKebab); // Convert

	if (!ALLOWED_API_TABLES.includes(tableName)) {
		return json(
			{ error: `Table '${tableName}' (from URL '${urlTableNameKebab}') not accessible.` },
			{ status: 403 }
		);
	}
	if (INSERT_PROTECTED_TABLES.has(tableName)) {
		return json(
			{ error: 'This table must be changed through its dedicated workflow.' },
			{ status: 403 }
		);
	}

	try {
		const parsedBody = await readJsonBody(request, { maxBytes: 256 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		const body = parsedBody.value; // Expects snake_case keys in the body
		if (!body || (typeof body !== 'object' && !Array.isArray(body))) {
			return json({ error: 'JSON object or array is required.' }, { status: 400 });
		}
		let sanitizedBody =
			tableName === 'volunteer_signup_shifts'
				? Array.isArray(body)
					? body.map((item) => {
							if (!item || typeof item !== 'object') return item;
							const clone = { ...item };
							delete clone.revision;
							return clone;
						})
					: (() => {
							const clone = { ...body };
							delete clone.revision;
							return clone;
						})()
				: body;
		if (Object.hasOwn(VOLUNTEER_TIMESTAMP_COLUMNS, tableName)) {
			sanitizedBody = Array.isArray(sanitizedBody)
				? await Promise.all(
						sanitizedBody.map((item) =>
							item && typeof item === 'object'
								? normalizeVolunteerRecordTimestamps({
										sbInstance,
										tableName,
										record: item
									})
								: item
						)
					)
				: await normalizeVolunteerRecordTimestamps({
						sbInstance,
						tableName,
						record: sanitizedBody
					});
		}
		const { data, error } = await sbInstance.from(tableName).insert(sanitizedBody).select();

		if (error) {
			console.error('Supabase POST error:', error);
			const mapped = resolveApiV1WriteError(error, {
				tableName,
				body: Array.isArray(body) ? body[0] : body
			});
			return json({ error: mapped.error }, { status: mapped.status });
		}
		return json({ data: data?.[0] || data }, { status: 201 });
	} catch (e) {
		console.error('Unexpected Supabase POST error:', e);
		return json({ error: 'Unable to complete request.' }, { status: 400 });
	}
}

/**
 * Parses and validates top-level column equality preconditions (`eq.<val>`, `is.null`, or bare value)
 * from URL search parameters for compare-and-swap `PUT`/`DELETE` mutations.
 *
 * @param {URLSearchParams | null | undefined} searchParams
 * @param {string} errorPrefix
 * @returns {{ ok: true, conditions: Array<{ op: 'eq' | 'is', key: string, val: string | null }> } | { ok: false, response: Response }}
 */
function parseEqualityPreconditions(searchParams, errorPrefix) {
	/** @type {Array<{ op: 'eq' | 'is', key: string, val: string | null }>} */
	const conditions = [];
	if (!searchParams) {
		return { ok: true, conditions };
	}

	for (const [key, value] of searchParams) {
		if (
			!/^[a-z_][a-z0-9_]*$/.test(key) ||
			RESERVED_QUERY_PARAMETERS.has(key) ||
			key === 'single' ||
			key === 'count'
		) {
			return {
				ok: false,
				response: json(
					{ error: `${errorPrefix} require top-level column equality filters.` },
					{ status: 400 }
				)
			};
		}
		if (value.length > MAX_FILTER_LENGTH) {
			return {
				ok: false,
				response: json({ error: 'Filter value is too long.' }, { status: 400 })
			};
		}
		if (value === 'is.null') {
			conditions.push({ op: 'is', key, val: null });
		} else if (value.startsWith('eq.')) {
			conditions.push({ op: 'eq', key, val: value.slice(3) });
		} else {
			const dotIndex = value.indexOf('.');
			const operator = dotIndex > 0 ? value.slice(0, dotIndex) : '';
			if (operator && Object.hasOwn(FILTER_METHODS, operator)) {
				return {
					ok: false,
					response: json(
						{ error: `${errorPrefix} require top-level column equality filters.` },
						{ status: 400 }
					)
				};
			}
			conditions.push({ op: 'eq', key, val: value });
		}
	}

	return { ok: true, conditions };
}

/**
 * @param {any} query
 * @param {Array<{ op: 'eq' | 'is', key: string, val: string | null }>} conditions
 */
function applyEqualityPreconditions(query, conditions) {
	let nextQuery = query;
	for (const condition of conditions) {
		if (condition.op === 'is') {
			nextQuery = nextQuery.is(condition.key, null);
		} else {
			nextQuery = nextQuery.eq(condition.key, condition.val);
		}
	}
	return nextQuery;
}

/**
 * @param {Record<string, any>} row
 * @param {Array<{ op: 'eq' | 'is', key: string, val: string | null }>} conditions
 */
function rowMatchesPreconditions(row, conditions) {
	return conditions.every((condition) => {
		const actual = row?.[condition.key];
		if (condition.op === 'is') {
			return actual === null || actual === undefined;
		}
		return actual !== null && actual !== undefined && String(actual) === String(condition.val);
	});
}

/**
 * Detects pre-migration deploy skew where `volunteer_signup_shifts.revision` is not yet present.
 *
 * @param {string} tableName
 * @param {Array<{ op: 'eq' | 'is', key: string, val: string | null }>} conditions
 * @param {any} error
 */
function isMissingSignupShiftRevisionColumnError(tableName, conditions, error) {
	if (tableName !== 'volunteer_signup_shifts' || !error || typeof error !== 'object') {
		return false;
	}
	if (!conditions.some((condition) => condition.key === 'revision')) {
		return false;
	}
	const code = String(error.code ?? '')
		.trim()
		.toUpperCase();
	const combined = [error.message, error.details, error.hint]
		.filter((part) => typeof part === 'string' && part.trim())
		.join(' ');
	if (!/\brevision\b/i.test(combined)) {
		return false;
	}
	return (
		code === '42703' ||
		code === 'PGRST204' ||
		/(does not exist|schema cache|could not find|unknown column)/i.test(combined)
	);
}

/**
 * @param {any} event
 */
export async function PUT(event) {
	const { request, params, url } = event;
	const { supabase: sbInstance, error: authError } = await getSupabaseInstance(event);
	if (authError) return authError;
	if (!sbInstance) return json({ error: 'Supabase client not available' }, { status: 500 });

	const pathParts = params.table.split('/');
	const urlTableNameKebab = pathParts[0];
	const tableName = kebabToSnake(urlTableNameKebab); // Convert
	const recordId = pathParts[1];

	if (!ALLOWED_API_TABLES.includes(tableName)) {
		return json(
			{ error: `Table '${tableName}' (from URL '${urlTableNameKebab}') not accessible.` },
			{ status: 403 }
		);
	}
	if (WRITE_PROTECTED_TABLES.has(tableName)) {
		return json(
			{ error: 'This table must be changed through its dedicated workflow.' },
			{ status: 403 }
		);
	}

	if (!recordId) {
		return json(
			{ error: 'Record ID must be provided in the URL path for PUT operations.' },
			{ status: 400 }
		);
	}
	try {
		/** @type {any} */
		const parsedBody = await readJsonBody(request, { maxBytes: 256 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		/** @type {any} */
		const body = parsedBody.value; // Expects snake_case keys in the body
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return json({ error: 'JSON object is required.' }, { status: 400 });
		}
		/** @type {any} */
		const pkConfig = TABLE_PRIMARY_KEYS[tableName];
		/** @type {any} */
		const primaryKeyColumn = Array.isArray(pkConfig) ? pkConfig[0] : pkConfig || 'id';
		if (body[primaryKeyColumn]) {
			delete body[primaryKeyColumn];
		}
		if (tableName === 'volunteer_signup_shifts' && Object.hasOwn(body, 'revision')) {
			delete body.revision;
		}
		const normalizedBody = Object.hasOwn(VOLUNTEER_TIMESTAMP_COLUMNS, tableName)
			? await normalizeVolunteerRecordTimestamps({
					sbInstance,
					tableName,
					record: body,
					primaryKeyColumn,
					recordId
				})
			: body;

		const parsedPreconditions = parseEqualityPreconditions(url?.searchParams, 'PUT preconditions');
		if (!parsedPreconditions.ok) {
			return parsedPreconditions.response;
		}
		let activeConditions = parsedPreconditions.conditions;

		let query = /** @type {any} */ (sbInstance)
			.from(tableName)
			.update(normalizedBody)
			.eq(primaryKeyColumn, recordId);
		query = applyEqualityPreconditions(query, activeConditions);

		let { data, error } = await query.select();
		if (error && isMissingSignupShiftRevisionColumnError(tableName, activeConditions, error)) {
			activeConditions = activeConditions.filter((condition) => condition.key !== 'revision');
			let fallbackQuery = /** @type {any} */ (sbInstance)
				.from(tableName)
				.update(normalizedBody)
				.eq(primaryKeyColumn, recordId);
			fallbackQuery = applyEqualityPreconditions(fallbackQuery, activeConditions);
			({ data, error } = await fallbackQuery.select());
		}

		if (error) {
			console.error('Supabase PUT error:', error);
			const mapped = resolveApiV1WriteError(error, { tableName, body: normalizedBody });
			return json({ error: mapped.error }, { status: mapped.status });
		}
		if (!data || data.length === 0) {
			if (activeConditions.length > 0) {
				const { data: currentRow, error: currentError } = await /** @type {any} */ (sbInstance)
					.from(tableName)
					.select('*')
					.eq(primaryKeyColumn, recordId)
					.maybeSingle();
				if (currentError) {
					console.error('Supabase PUT conflict check error:', currentError);
					const mapped = resolveApiV1WriteError(currentError, { tableName, body });
					return json({ error: mapped.error }, { status: mapped.status });
				}
				if (currentRow && !rowMatchesPreconditions(currentRow, activeConditions)) {
					return json(
						{
							error: 'Record changed before this update could be saved.',
							code: 'CONFLICT',
							data: currentRow
						},
						{ status: 409 }
					);
				}
			}
			return json({ error: 'Record not found or user lacks permission.' }, { status: 404 });
		}
		return json({ data: data[0] });
	} catch (e) {
		console.error('Unexpected Supabase PUT error:', e);
		return json({ error: 'Unable to complete request.' }, { status: 400 });
	}
}

/**
 * @param {any} event
 */
export async function DELETE(event) {
	const { params, url } = event;
	const { supabase: sbInstance, error: authError } = await getSupabaseInstance(event);
	if (authError) return authError;
	if (!sbInstance) return json({ error: 'Supabase client not available' }, { status: 500 });

	const pathParts = params.table.split('/');
	const urlTableNameKebab = pathParts[0];
	const tableName = kebabToSnake(urlTableNameKebab); // Convert
	const recordId = pathParts[1];

	if (!ALLOWED_API_TABLES.includes(tableName)) {
		return json(
			{ error: `Table '${tableName}' (from URL '${urlTableNameKebab}') not accessible.` },
			{ status: 403 }
		);
	}
	if (WRITE_PROTECTED_TABLES.has(tableName)) {
		return json(
			{ error: 'This table must be changed through its dedicated workflow.' },
			{ status: 403 }
		);
	}

	const pkConfig = TABLE_PRIMARY_KEYS[tableName];
	const primaryKeyColumn = Array.isArray(pkConfig) ? pkConfig[0] : pkConfig || 'id';
	/** @type {Array<{ op: 'eq' | 'is', key: string, val: string | null }>} */
	let recordPreconditions = [];

	let query = /** @type {any} */ (sbInstance).from(tableName).delete();

	if (recordId) {
		const parsedPreconditions = parseEqualityPreconditions(
			url?.searchParams,
			'DELETE preconditions'
		);
		if (!parsedPreconditions.ok) {
			return parsedPreconditions.response;
		}
		recordPreconditions = parsedPreconditions.conditions;
		query = query.eq(primaryKeyColumn, recordId);
		query = applyEqualityPreconditions(query, recordPreconditions);
	} else {
		let conditionCount = 0;
		for (const [key, value] of url.searchParams) {
			const parts = value.split('.');
			const isEqualityFilter = parts.length === 1 || (parts.length === 2 && parts[0] === 'eq');
			if (
				!isEqualityFilter ||
				!/^[a-z_][a-z0-9_]*$/.test(key) ||
				RESERVED_QUERY_PARAMETERS.has(key)
			) {
				return json(
					{ error: 'DELETE requires top-level column equality filters.' },
					{ status: 400 }
				);
			}
			query = query.eq(key, parts.at(-1));
			conditionCount++;
		}
		if (!conditionCount) {
			return json(
				{
					error:
						'Record ID in path or match conditions in query parameters are required for DELETE.'
				},
				{ status: 400 }
			);
		}
	}

	let { data, error } = await query.select();
	if (
		error &&
		recordId &&
		isMissingSignupShiftRevisionColumnError(tableName, recordPreconditions, error)
	) {
		recordPreconditions = recordPreconditions.filter((condition) => condition.key !== 'revision');
		let fallbackQuery = /** @type {any} */ (sbInstance)
			.from(tableName)
			.delete()
			.eq(primaryKeyColumn, recordId);
		fallbackQuery = applyEqualityPreconditions(fallbackQuery, recordPreconditions);
		({ data, error } = await fallbackQuery.select());
	}

	if (error) {
		console.error('Supabase DELETE error:', error);
		const mapped = resolveApiV1WriteError(error, { tableName });
		return json({ error: mapped.error }, { status: mapped.status });
	}
	if (recordId && recordPreconditions.length > 0 && (!data || data.length === 0)) {
		const { data: currentRow, error: currentError } = await /** @type {any} */ (sbInstance)
			.from(tableName)
			.select('*')
			.eq(primaryKeyColumn, recordId)
			.maybeSingle();
		if (currentError) {
			console.error('Supabase DELETE conflict check error:', currentError);
			const mapped = resolveApiV1WriteError(currentError, { tableName });
			return json({ error: mapped.error }, { status: mapped.status });
		}
		if (currentRow && !rowMatchesPreconditions(currentRow, recordPreconditions)) {
			return json(
				{
					error: 'Record changed before this update could be saved.',
					code: 'CONFLICT',
					data: currentRow
				},
				{ status: 409 }
			);
		}
	}
	return json(
		{ message: 'Delete successful or record not found/no permission.', deleted: data },
		{ status: 200 }
	);
}
