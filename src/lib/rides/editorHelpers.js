import { canonicalizeTimezone, getCachedDateTimeFormat } from '#lib/calendar/monthGrid.js';

/**
 * @param {string} raw
 * @returns {string | null}
 */
function parseCivilDateTimeValue(raw) {
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/.exec(raw);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = match[6] ? Number(match[6]) : 0;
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
	if (
		probe.getUTCFullYear() !== year ||
		probe.getUTCMonth() !== month - 1 ||
		probe.getUTCDate() !== day
	) {
		return null;
	}
	return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`;
}

/**
 * Format an ISO timestamp or Date as a civil `YYYY-MM-DDTHH:mm` value in `timezone`
 * (falling back to runtime local civil components when `timezone` is omitted or invalid).
 * @param {unknown} value
 * @param {unknown} [timezone]
 * @returns {string}
 */
export function toLocalDateTimeValue(value, timezone) {
	if (!value) return '';
	if (typeof value === 'string') {
		const civil = parseCivilDateTimeValue(value.trim());
		if (civil) return civil;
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
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * @param {Record<string, any> | null | undefined} occurrence
 * @param {unknown} [timezone]
 */
export function buildOccurrenceDraft(occurrence, timezone = occurrence?.timezone) {
	if (!occurrence) return null;
	return {
		id: occurrence.id,
		titleOverride: occurrence.title_override || '',
		startsAt: toLocalDateTimeValue(occurrence.starts_at, timezone),
		endsAt: toLocalDateTimeValue(occurrence.ends_at, timezone),
		status: occurrence.status,
		startLocationName: occurrence.start_location_name || '',
		startLocationAddress: occurrence.start_location_address || '',
		startLatitude: occurrence.start_latitude ?? null,
		startLongitude: occurrence.start_longitude ?? null,
		endLocationName: occurrence.end_location_name || '',
		endLocationAddress: occurrence.end_location_address || '',
		endLatitude: occurrence.end_latitude ?? null,
		endLongitude: occurrence.end_longitude ?? null
	};
}

/**
 * Partition an occurrence's RSVP list into active (`going`) and `cancelled` entries.
 * @param {Array<Record<string, any>> | null | undefined} [rsvps]
 */
export function partitionOccurrenceRsvps(rsvps = []) {
	const entries = Array.isArray(rsvps) ? rsvps.filter(Boolean) : [];
	return {
		going: entries.filter((entry) => entry.status === 'going'),
		cancelled: entries.filter((entry) => entry.status === 'cancelled')
	};
}

/**
 * Filter an occurrence's RSVP list by status (`'going'` by default, or `'cancelled'`).
 * @param {Array<Record<string, any>> | null | undefined} [rsvps]
 * @param {'going' | 'cancelled' | string} [statusFilter]
 */
export function filterOccurrenceRoster(rsvps = [], statusFilter = 'going') {
	const { going, cancelled } = partitionOccurrenceRsvps(rsvps);
	return statusFilter === 'cancelled' ? cancelled : going;
}

/**
 * Count unique active (`going`) participant email addresses, matching `/api/rides/[rideId]/emails`.
 * @param {Array<Record<string, any>> | null | undefined} [rsvps]
 */
export function countActiveRsvpRecipients(rsvps = []) {
	const { going } = partitionOccurrenceRsvps(rsvps);
	return new Set(
		going
			.map((entry) =>
				entry?.participantEmail == null ? '' : String(entry.participantEmail).trim()
			)
			.filter(Boolean)
	).size;
}

export function buildHostGroupOptions(hostGroups = []) {
	return (hostGroups ?? []).map((group) => ({
		label: group.name || '',
		value: String(group.id),
		slug: group.slug || ''
	}));
}

export function filterHostGroupOptions(options = [], inputValue = '') {
	const query = (inputValue == null ? '' : String(inputValue)).trim().toLowerCase();
	if (!query) {
		return options;
	}
	return options.filter(
		(option) =>
			option.label?.toLowerCase().includes(query) || option.slug?.toLowerCase().includes(query)
	);
}
