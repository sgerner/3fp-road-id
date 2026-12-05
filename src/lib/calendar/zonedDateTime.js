import { canonicalizeTimezone, getCachedDateTimeFormat } from '#lib/calendar/monthGrid.js';

/**
 * Parse an offset-free civil `YYYY-MM-DD[T ]HH:mm(:ss(.sss...))` string into validated components.
 * Returns `null` when an explicit `Z` or `±HH:MM` offset is present or components are out of range.
 * @param {unknown} raw
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, second: number, millisecond: number } | null}
 */
export function parseCivilDateTimeParts(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/.exec(
		trimmed
	);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = match[6] ? Number(match[6]) : 0;
	const millisecond = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > 31 ||
		hour < 0 ||
		hour > 23 ||
		minute < 0 ||
		minute > 59 ||
		second < 0 ||
		second > 59
	) {
		return null;
	}
	const probe = new Date(Date.UTC(year, month - 1, day));
	probe.setUTCFullYear(year, month - 1, day);
	if (
		probe.getUTCFullYear() !== year ||
		probe.getUTCMonth() !== month - 1 ||
		probe.getUTCDate() !== day
	) {
		return null;
	}
	return { year, month, day, hour, minute, second, millisecond };
}

/**
 * Extract civil wall-clock components of a `Date` in `timezone`.
 * @param {Date} date
 * @param {unknown} timezone
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, second: number, millisecond: number }}
 */
export function getZonedDateTimeParts(date, timezone) {
	const canonicalTz = canonicalizeTimezone(timezone) || 'UTC';
	const parts = getCachedDateTimeFormat(
		canonicalTz,
		{
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hourCycle: 'h23'
		},
		'en-US'
	).formatToParts(date);
	/** @type {Record<string, string>} */
	const map = {};
	for (const part of parts) {
		if (part.type !== 'literal') map[part.type] = part.value;
	}
	const hourRaw = Number(map.hour);
	return {
		year: Number(map.year),
		month: Number(map.month),
		day: Number(map.day),
		hour: hourRaw === 24 ? 0 : hourRaw,
		minute: Number(map.minute),
		second: Number(map.second),
		millisecond: ((date.getTime() % 1000) + 1000) % 1000
	};
}

/**
 * Deterministically resolve civil wall-clock components in `timezone` to a UTC `Date`:
 * - Exact single instants resolve directly.
 * - Fall-back overlaps select the earlier (pre-transition) occurrence.
 * - Spring-forward gaps advance forward across the DST gap (`targetWallMs - beforeOffset`).
 * @param {{ year: number, month: number, day: number, hour: number, minute: number, second?: number, millisecond?: number }} parts
 * @param {unknown} [timezone]
 * @returns {Date}
 */
export function resolveCivilDateTimeToUtcDate(parts, timezone = 'UTC') {
	const canonicalTz = canonicalizeTimezone(timezone) || 'UTC';
	const second = parts.second ?? 0;
	const ms = parts.millisecond ?? 0;
	const targetWallDate = new Date(0);
	targetWallDate.setUTCFullYear(parts.year, parts.month - 1, parts.day);
	targetWallDate.setUTCHours(parts.hour, parts.minute, second, ms);
	const targetWallMs = targetWallDate.getTime();
	if (canonicalTz === 'UTC') {
		return new Date(targetWallMs);
	}

	/** @param {number} utcMs */
	const wallMsAt = (utcMs) => {
		const zoned = getZonedDateTimeParts(new Date(utcMs), canonicalTz);
		const wallDate = new Date(0);
		wallDate.setUTCFullYear(zoned.year, zoned.month - 1, zoned.day);
		wallDate.setUTCHours(zoned.hour, zoned.minute, zoned.second, zoned.millisecond);
		return wallDate.getTime();
	};
	/** @param {number} utcMs */
	const offsetAt = (utcMs) => wallMsAt(utcMs) - utcMs;

	const approxUtcMs = targetWallMs - offsetAt(targetWallMs);
	const beforeOffset = offsetAt(approxUtcMs - 6 * 3600_000);
	const afterOffset = offsetAt(approxUtcMs + 6 * 3600_000);

	const candidateBefore = targetWallMs - beforeOffset;
	if (wallMsAt(candidateBefore) === targetWallMs) {
		return new Date(candidateBefore);
	}

	const candidateAfter = targetWallMs - afterOffset;
	if (wallMsAt(candidateAfter) === targetWallMs) {
		return new Date(candidateAfter);
	}

	return new Date(candidateBefore);
}

/**
 * Format an ISO timestamp, civil datetime string, or Date as a civil `YYYY-MM-DDTHH:mm` value in
 * `timezone` (falling back to runtime local civil components when `timezone` is omitted or invalid).
 * @param {unknown} value
 * @param {unknown} [timezone]
 * @returns {string}
 */
export function toLocalDateTimeValue(value, timezone) {
	if (!value) return '';
	if (typeof value === 'string') {
		const civil = parseCivilDateTimeParts(value);
		if (civil) {
			const pad2 = (/** @type {number} */ part) => String(part).padStart(2, '0');
			return `${String(civil.year).padStart(4, '0')}-${pad2(civil.month)}-${pad2(civil.day)}T${pad2(civil.hour)}:${pad2(civil.minute)}`;
		}
	}
	const date = value instanceof Date ? value : new Date(/** @type {string | number} */ (value));
	if (Number.isNaN(date.getTime())) return '';

	const canonicalTz = canonicalizeTimezone(timezone);
	if (canonicalTz) {
		const parts = getCachedDateTimeFormat(
			canonicalTz,
			{
				year: 'numeric',
				month: '2-digit',
				day: '2-digit',
				hour: '2-digit',
				minute: '2-digit',
				hourCycle: 'h23'
			},
			'en-US'
		).formatToParts(date);
		let year = '';
		let month = '';
		let day = '';
		let hour = '';
		let minute = '';
		for (const part of parts) {
			if (part.type === 'year') year = part.value;
			else if (part.type === 'month') month = part.value;
			else if (part.type === 'day') day = part.value;
			else if (part.type === 'hour') hour = part.value === '24' ? '00' : part.value;
			else if (part.type === 'minute') minute = part.value;
		}
		if (year && month && day && hour && minute) {
			return `${year}-${month}-${day}T${hour}:${minute}`;
		}
	}

	const pad = (/** @type {number} */ part) => String(part).padStart(2, '0');
	return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Parse a `Date`, ISO timestamp with offset, or offset-free `datetime-local` string in `timezone`.
 * @param {unknown} value
 * @param {unknown} [timezone='UTC']
 * @returns {string | null}
 */
export function toZonedIso(value, timezone = 'UTC') {
	if (value === null || value === undefined || value === '') return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	const raw = String(value).trim();
	if (!raw) return null;
	const civilParts = parseCivilDateTimeParts(raw);
	if (civilParts) {
		const canonicalTz = canonicalizeTimezone(timezone) || 'UTC';
		return resolveCivilDateTimeToUtcDate(civilParts, canonicalTz).toISOString();
	}
	const date = new Date(raw);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Check whether a string is a complete modern civil `datetime-local` value (`year` in 1900..9999),
 * ignoring intermediate partial-year keystrokes such as `0002-10-09T16:00`.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCompleteModernCivilDateTime(value) {
	const parts = parseCivilDateTimeParts(value);
	return Boolean(parts && parts.year >= 1900 && parts.year <= 9999);
}

/**
 * Convert a civil `datetime-local` value (or timestamp formatted in `timezone`) to epoch-like wall-clock ms.
 * @param {unknown} value
 * @param {unknown} [timezone]
 * @returns {number | null}
 */
function toCivilWallMs(value, timezone) {
	const civilStr = typeof value === 'string' ? toLocalDateTimeValue(value, timezone) : '';
	const parts = parseCivilDateTimeParts(civilStr);
	if (!parts || parts.year < 1900 || parts.year > 9999) return null;
	return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
}

/**
 * Format wall-clock ms back to a `YYYY-MM-DDTHH:mm` civil `datetime-local` string.
 * @param {number} wallMs
 * @returns {string}
 */
function formatCivilWallMs(wallMs) {
	const date = new Date(wallMs);
	const pad2 = (/** @type {number} */ part) => String(part).padStart(2, '0');
	return `${String(date.getUTCFullYear()).padStart(4, '0')}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

/**
 * Rebase `eventEnd` and all role shifts by the civil wall-clock delta of `eventStart`
 * (`nextStartWallMs - prevStartWallMs`), preserving opening pre-event shifts, interior shifts,
 * multi-day shifts, closing shifts, and durations without browser-local DST drift.
 *
 * @template {Record<string, any>} TOpp
 * @param {{
 *   prevEventStart?: string | null,
 *   prevEventEnd?: string | null,
 *   nextEventStart?: string | null,
 *   nextEventEnd?: string | null,
 *   explicitEventEndChanged?: boolean,
 *   timezone?: string | null,
 *   opportunities?: TOpp[]
 * }} params
 * @returns {{
 *   eventEnd: string,
 *   opportunities: TOpp[],
 *   rebased: boolean,
 *   nextAnchorStart: string
 * }}
 */
export function rebaseVolunteerScheduleByStartDelta({
	prevEventStart = '',
	prevEventEnd = '',
	nextEventStart = '',
	nextEventEnd = '',
	explicitEventEndChanged = false,
	timezone = 'UTC',
	opportunities = []
}) {
	const prevStartStr = String(prevEventStart ?? '').trim();
	const prevEndStr = String(prevEventEnd ?? '').trim();
	const nextStartStr = String(nextEventStart ?? '').trim();
	let resolvedEventEnd = String(nextEventEnd ?? '').trim();

	const prevStartWallMs = toCivilWallMs(prevStartStr, timezone);
	const nextStartWallMs = toCivilWallMs(nextStartStr, timezone);

	// Ignore partial-year typing or cleared start input without mutating shifts or anchor
	if (!nextStartStr || nextStartWallMs === null) {
		return {
			eventEnd: resolvedEventEnd,
			opportunities,
			rebased: false,
			nextAnchorStart: prevStartStr
		};
	}

	// First-time eventStart entry (no prior anchor): seed empty shift boundaries
	if (prevStartWallMs === null) {
		const nextEndWallMs = toCivilWallMs(resolvedEventEnd, timezone);
		const seededOpportunities = opportunities.map((opp) => ({
			...opp,
			shifts: (opp?.shifts ?? []).map((shift) => {
				let startsAt = shift?.startsAt || '';
				let endsAt = shift?.endsAt || '';
				if (!startsAt) {
					startsAt = nextStartStr;
				}
				const shiftStartWallMs = toCivilWallMs(startsAt, timezone);
				if (
					!endsAt &&
					resolvedEventEnd &&
					nextEndWallMs !== null &&
					(shiftStartWallMs === null || nextEndWallMs > shiftStartWallMs)
				) {
					endsAt = resolvedEventEnd;
				}
				if (startsAt === (shift?.startsAt || '') && endsAt === (shift?.endsAt || '')) {
					return shift;
				}
				return { ...shift, startsAt, endsAt };
			})
		}));
		return {
			eventEnd: resolvedEventEnd,
			opportunities: seededOpportunities,
			rebased: true,
			nextAnchorStart: nextStartStr
		};
	}

	const deltaWallMs = nextStartWallMs - prevStartWallMs;

	if (deltaWallMs !== 0) {
		if (!explicitEventEndChanged && prevEndStr) {
			const prevEndWallMs = toCivilWallMs(prevEndStr, timezone);
			if (prevEndWallMs !== null) {
				resolvedEventEnd = formatCivilWallMs(prevEndWallMs + deltaWallMs);
			}
		}
		const nextEndWallMs = toCivilWallMs(resolvedEventEnd, timezone);
		const rebasedOpportunities = opportunities.map((opp) => ({
			...opp,
			shifts: (opp?.shifts ?? []).map((shift) => {
				const rawStartsAt = shift?.startsAt || '';
				const rawEndsAt = shift?.endsAt || '';
				const shiftTz = shift?.timezone || timezone;
				const shiftStartWallMs = rawStartsAt ? toCivilWallMs(rawStartsAt, shiftTz) : null;
				const shiftEndWallMs = rawEndsAt ? toCivilWallMs(rawEndsAt, shiftTz) : null;

				const startsAt =
					shiftStartWallMs !== null
						? formatCivilWallMs(shiftStartWallMs + deltaWallMs)
						: rawStartsAt || nextStartStr;
				let endsAt = rawEndsAt;
				if (shiftEndWallMs !== null) {
					endsAt = formatCivilWallMs(shiftEndWallMs + deltaWallMs);
				} else if (!rawEndsAt && resolvedEventEnd && nextEndWallMs !== null) {
					const updatedStartWallMs = toCivilWallMs(startsAt, shiftTz);
					if (updatedStartWallMs === null || nextEndWallMs > updatedStartWallMs) {
						endsAt = resolvedEventEnd;
					}
				}

				if (startsAt === rawStartsAt && endsAt === rawEndsAt) {
					return shift;
				}
				return { ...shift, startsAt, endsAt };
			})
		}));

		return {
			eventEnd: resolvedEventEnd,
			opportunities: rebasedOpportunities,
			rebased: true,
			nextAnchorStart: nextStartStr
		};
	}

	// eventStart unchanged (delta === 0): if eventEnd changed, populate empty shift ends or update full-window defaults
	if (resolvedEventEnd && resolvedEventEnd !== prevEndStr) {
		const nextEndWallMs = toCivilWallMs(resolvedEventEnd, timezone);
		const updatedOpportunities = opportunities.map((opp) => ({
			...opp,
			shifts: (opp?.shifts ?? []).map((shift) => {
				const startsAt = shift?.startsAt || '';
				let endsAt = shift?.endsAt || '';
				const shiftTz = shift?.timezone || timezone;
				const shiftStartWallMs = startsAt ? toCivilWallMs(startsAt, shiftTz) : null;
				if (
					nextEndWallMs !== null &&
					(!endsAt || (startsAt === nextStartStr && endsAt === prevEndStr)) &&
					(shiftStartWallMs === null || nextEndWallMs > shiftStartWallMs)
				) {
					endsAt = resolvedEventEnd;
				}
				if (endsAt === (shift?.endsAt || '')) {
					return shift;
				}
				return { ...shift, endsAt };
			})
		}));

		return {
			eventEnd: resolvedEventEnd,
			opportunities: updatedOpportunities,
			rebased: false,
			nextAnchorStart: nextStartStr
		};
	}

	return {
		eventEnd: resolvedEventEnd,
		opportunities,
		rebased: false,
		nextAnchorStart: nextStartStr
	};
}
