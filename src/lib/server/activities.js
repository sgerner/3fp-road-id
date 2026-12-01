import { eventLocation } from '#lib/calendar/links.js';
import { getCachedDateTimeFormat, toEventDateKey } from '#lib/calendar/monthGrid.js';
import { RIDES_CHUNK_SIZE, RIDES_SAFETY_CEILING } from '#lib/server/rideDirectory.js';
import { projectLoadedRideRecord, sanitizeCoordinatePair } from '#lib/server/rideReadProjection.js';
import { resolveVerifiedSession } from '#lib/server/session.js';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient.js';
import { normalizeTimezone, resolveTimezoneFromCoordinates } from '#lib/server/timezones.js';

const MAX_OCCURRENCE_MONTHS = 18;
const ACTIVITY_SELECT = `
	id,
	activity_type,
	host_user_id,
	host_group_id,
	group:groups(id,slug,name,city,state_region,country),
	created_by_user_id,
	created_at,
	updated_at,
	published_at,
	title,
	slug,
	summary,
	description,
	timezone,
	starts_at,
	ends_at,
	next_occurrence_start,
	next_occurrence_end,
	status,
	start_location_name,
	start_location_address,
	start_latitude,
	start_longitude,
	contact_email,
	contact_phone
`;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function slugify(value) {
	return safeTrim(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, '')
		.replace(/[\s_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

function asArray(value) {
	return Array.isArray(value) ? value : [];
}

function normalizeUrlList(value) {
	return uniq(
		asArray(value)
			.map((entry) => safeTrim(entry))
			.filter((entry) => /^https?:\/\//i.test(entry))
	);
}

function toIso(value) {
	if (!value) return null;
	const date = value instanceof Date ? value : new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Parse an offset-free civil `YYYY-MM-DD[T ]HH:mm(:ss(.sss))` string into validated components.
 * Returns `null` when an explicit `Z` or `±HH:MM` offset is present or components are out of range.
 * @param {string} raw
 */
function parseCivilDateTimeParts(raw) {
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/.exec(
		raw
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
 * @param {string} timezone
 */
function getZonedDateTimeParts(date, timezone) {
	const canonicalTz = normalizeTimezone(timezone, 'UTC');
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
 * @param {{ year: number, month: number, day: number, hour: number, minute: number, second: number, millisecond?: number }} parts
 * @param {string} [timezone]
 */
function resolveCivilDateTimeToUtcDate(parts, timezone = 'UTC') {
	const canonicalTz = normalizeTimezone(timezone, 'UTC');
	const ms = parts.millisecond ?? 0;
	const targetWallMs = Date.UTC(
		parts.year,
		parts.month - 1,
		parts.day,
		parts.hour,
		parts.minute,
		parts.second,
		ms
	);
	if (canonicalTz === 'UTC') {
		return new Date(targetWallMs);
	}

	/** @param {number} utcMs */
	const wallMsAt = (utcMs) => {
		const zoned = getZonedDateTimeParts(new Date(utcMs), canonicalTz);
		return Date.UTC(
			zoned.year,
			zoned.month - 1,
			zoned.day,
			zoned.hour,
			zoned.minute,
			zoned.second,
			zoned.millisecond
		);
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
 * Parse a `Date`, ISO timestamp with offset, or offset-free `datetime-local` string in `timezone`.
 * @param {unknown} value
 * @param {string | null | undefined} [timezone]
 * @returns {string | null}
 */
export function toZonedIso(value, timezone = 'UTC') {
	if (!value) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	const raw = safeTrim(value);
	if (!raw) return null;
	const civilParts = parseCivilDateTimeParts(raw);
	if (civilParts) {
		return resolveCivilDateTimeToUtcDate(
			civilParts,
			normalizeTimezone(timezone, 'UTC')
		).toISOString();
	}
	return toIso(raw);
}

function normalizeOccurrenceStartKey(value) {
	return toIso(value) || safeTrim(value);
}

function toNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function toInteger(value) {
	const parsed = toNumber(value);
	return parsed === null ? null : Math.round(parsed);
}

function coerceBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase();
		if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
		if (['false', '0', 'no', 'off'].includes(normalized)) return false;
	}
	return fallback;
}

function uniq(values) {
	return Array.from(new Set(values.filter((value) => value !== null && value !== undefined)));
}

function toDateOnlyUtc(value) {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(
		date.getUTCDate()
	).padStart(2, '0')}`;
}

function parseDateOnly(value) {
	if (!value) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value).trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]) - 1;
	const day = Number(match[3]);
	const probe = new Date(Date.UTC(year, month, day));
	if (
		probe.getUTCFullYear() !== year ||
		probe.getUTCMonth() !== month ||
		probe.getUTCDate() !== day
	) {
		return null;
	}
	return { year, month, day };
}

function formatDateOnlyParts({ year, month, day }) {
	return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(
		day
	).padStart(2, '0')}`;
}

function addCivilMonthsParts({ year, month, day }, months) {
	const totalMonths = year * 12 + month + months;
	const nextYear = Math.floor(totalMonths / 12);
	const nextMonth = ((totalMonths % 12) + 12) % 12;
	const daysInNextMonth = new Date(Date.UTC(nextYear, nextMonth + 1, 0)).getUTCDate();
	return {
		year: nextYear,
		month: nextMonth,
		day: Math.min(day, daysInNextMonth)
	};
}

function buildZonedDateFromCivilParts({ year, month, day }, templateParts, timezone) {
	return resolveCivilDateTimeToUtcDate(
		{
			year,
			month: month + 1,
			day,
			hour: templateParts.hour,
			minute: templateParts.minute,
			second: templateParts.second,
			millisecond: templateParts.millisecond
		},
		timezone
	);
}

function isoWeekday(date) {
	const day = date.getUTCDay();
	return day === 0 ? 7 : day;
}

function startOfUtcDay(date) {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addUtcDays(date, days) {
	const next = new Date(date);
	next.setUTCDate(next.getUTCDate() + days);
	return next;
}

function addUtcMonths(date, months) {
	const next = new Date(date);
	next.setUTCMonth(next.getUTCMonth() + months);
	return next;
}

export function formatOccurrenceTitle(activity, occurrence) {
	return safeTrim(occurrence?.title_override) || safeTrim(activity?.title) || 'Ride';
}

export async function getActivityClient(cookies) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	return {
		user,
		supabase: createRequestSupabaseClient(accessToken)
	};
}

export function getActivityServiceClient() {
	return createServiceSupabaseClient();
}

export async function canManageActivity(supabase, activityEventId) {
	if (!activityEventId) return false;
	const { data, error } = await supabase.rpc('can_manage_activity', {
		target_activity_event_id: activityEventId
	});
	if (error) throw error;
	return Boolean(data);
}

export async function ensureUniqueActivitySlug(supabase, source, excludeId = null) {
	const base = slugify(source) || 'ride';
	let attempt = 0;
	let candidate = base;

	while (attempt < 50) {
		let query = supabase
			.from('activity_events')
			.select('id', { count: 'exact', head: true })
			.eq('slug', candidate);
		if (excludeId) query = query.neq('id', excludeId);
		const { count, error } = await query;
		if (error) throw error;
		if (!count) return candidate;
		attempt += 1;
		candidate = `${base}-${attempt + 1}`;
	}

	return `${base}-${Date.now()}`;
}

export function normalizeEmailTemplate(template = {}, index = 0) {
	return {
		id: template.id ?? `template-${index + 1}`,
		name: safeTrim(template.name) || `Reminder ${index + 1}`,
		templateType: safeTrim(template.template_type ?? template.templateType) || 'reminder',
		sendOffsetMinutes: toInteger(
			template.send_offset_minutes ?? template.sendOffsetMinutes ?? template.offsetMinutes
		),
		subject: safeTrim(template.subject),
		body: safeTrim(template.body),
		isActive: coerceBoolean(template.is_active ?? template.isActive, true)
	};
}

export function normalizeRidePayload(payload = {}) {
	const submittedTimezone = safeTrim(payload.timezone);
	const canonicalTimezone =
		resolveTimezoneFromCoordinates(
			payload.startLatitude ?? payload.start_latitude,
			payload.startLongitude ?? payload.start_longitude
		) || normalizeTimezone(submittedTimezone);

	return {
		activity: {
			title: safeTrim(payload.title),
			slug: safeTrim(payload.slug),
			summary: safeTrim(payload.summary) || null,
			description: safeTrim(payload.description) || null,
			status: safeTrim(payload.status) || 'draft',
			timezone: canonicalTimezone,
			is_host: coerceBoolean(payload.isHost ?? payload.is_host, true),
			starts_at: toZonedIso(payload.startsAt ?? payload.starts_at, canonicalTimezone),
			ends_at: toZonedIso(payload.endsAt ?? payload.ends_at, canonicalTimezone),
			start_location_name: safeTrim(payload.startLocationName ?? payload.start_location_name),
			start_location_address:
				safeTrim(payload.startLocationAddress ?? payload.start_location_address) || null,
			start_latitude: toNumber(payload.startLatitude ?? payload.start_latitude),
			start_longitude: toNumber(payload.startLongitude ?? payload.start_longitude),
			contact_email: safeTrim(payload.contactEmail ?? payload.contact_email) || null,
			contact_phone: safeTrim(payload.contactPhone ?? payload.contact_phone) || null,
			host_group_id: safeTrim(payload.hostGroupId ?? payload.host_group_id) || null
		},
		ride: {
			image_urls: normalizeUrlList(payload.imageUrls ?? payload.image_urls),
			participant_visibility:
				safeTrim(payload.participantVisibility ?? payload.participant_visibility) || 'public',
			end_location_name: safeTrim(payload.endLocationName ?? payload.end_location_name) || null,
			end_location_address:
				safeTrim(payload.endLocationAddress ?? payload.end_location_address) || null,
			end_latitude: toNumber(payload.endLatitude ?? payload.end_latitude),
			end_longitude: toNumber(payload.endLongitude ?? payload.end_longitude),
			estimated_distance_miles: toNumber(
				payload.estimatedDistanceMiles ?? payload.estimated_distance_miles
			),
			estimated_duration_minutes: toInteger(
				payload.estimatedDurationMinutes ?? payload.estimated_duration_minutes
			),
			elevation_gain_feet: toInteger(payload.elevationGainFeet ?? payload.elevation_gain_feet),
			pace_notes: safeTrim(payload.paceNotes ?? payload.pace_notes) || null,
			is_no_drop: coerceBoolean(payload.isNoDrop ?? payload.is_no_drop, true),
			surface_types: uniq(
				asArray(payload.surfaceTypes ?? payload.surface_types).map(safeTrim)
			).filter(Boolean),
			bike_suitability: uniq(
				asArray(payload.bikeSuitability ?? payload.bike_suitability).map(safeTrim)
			).filter(Boolean),
			accessibility_notes:
				safeTrim(payload.accessibilityNotes ?? payload.accessibility_notes) || null,
			waiver_required: coerceBoolean(payload.waiverRequired ?? payload.waiver_required, false)
		},
		recurrence: {
			enabled: coerceBoolean(payload.recurrenceEnabled ?? payload.recurrence_enabled, false),
			frequency: safeTrim(payload.recurrenceFrequency ?? payload.recurrence_frequency) || 'weekly',
			interval_count: Math.max(
				1,
				toInteger(payload.recurrenceInterval ?? payload.recurrence_interval) ?? 1
			),
			by_weekdays: uniq(
				asArray(payload.recurrenceWeekdays ?? payload.recurrence_weekdays)
					.map((value) => toInteger(value))
					.filter((value) => value !== null && value >= 1 && value <= 7)
			),
			by_set_positions: uniq(
				asArray(payload.recurrenceMonthPositions ?? payload.recurrence_month_positions)
					.map((value) => toInteger(value))
					.filter((value) => value !== null && [-1, 1, 2, 3, 4].includes(value))
			),
			until_on: safeTrim(payload.recurrenceUntilOn ?? payload.recurrence_until_on) || null
		},
		difficultyLevelIds: uniq(
			asArray(payload.difficultyLevelIds ?? payload.difficulty_level_ids)
				.map((value) => toInteger(value))
				.filter(Boolean)
		),
		ridingDisciplineIds: uniq(
			asArray(payload.ridingDisciplineIds ?? payload.riding_discipline_ids)
				.map((value) => toInteger(value))
				.filter(Boolean)
		),
		exclusions: asArray(payload.exclusions)
			.map((entry) => ({
				id: safeTrim(entry?.id) || null,
				starts_on: safeTrim(entry?.starts_on ?? entry?.startsOn),
				ends_on: safeTrim(entry?.ends_on ?? entry?.endsOn),
				note: safeTrim(entry?.note) || null
			}))
			.filter((entry) => entry.starts_on && entry.ends_on),
		emailTemplates: asArray(payload.emailTemplates ?? payload.email_templates)
			.map((template, index) => normalizeEmailTemplate(template, index))
			.filter((template) => template.subject && template.body)
	};
}

function generateWeeklyOccurrences({
	templateStart,
	templateParts,
	timezone,
	durationMs,
	rule,
	horizonDateKey,
	exclusions
}) {
	/** @type {Array<{ starts_at: string, ends_at: string }>} */
	const results = [];
	const firstDate = parseDateOnly(rule.starts_on);
	const horizonDate = parseDateOnly(horizonDateKey);
	if (!firstDate || !horizonDate) return results;
	const cursor = startOfUtcDay(new Date(Date.UTC(firstDate.year, firstDate.month, firstDate.day)));
	const horizonCursor = startOfUtcDay(
		new Date(Date.UTC(horizonDate.year, horizonDate.month, horizonDate.day))
	);
	const templateCivilDay = new Date(
		Date.UTC(templateParts.year, templateParts.month - 1, templateParts.day)
	);
	const weekdays = rule.by_weekdays.length ? rule.by_weekdays : [isoWeekday(templateCivilDay)];
	for (let day = new Date(cursor); day <= horizonCursor; day = addUtcDays(day, 1)) {
		const diffDays = Math.round((day.getTime() - cursor.getTime()) / 86_400_000);
		const weekIndex = Math.floor(diffDays / 7);
		if (weekIndex % rule.interval_count !== 0) continue;
		if (!weekdays.includes(isoWeekday(day))) continue;
		const candidateDateKey = toDateOnlyUtc(day);
		const startsAt = buildZonedDateFromCivilParts(
			{
				year: day.getUTCFullYear(),
				month: day.getUTCMonth(),
				day: day.getUTCDate()
			},
			templateParts,
			timezone
		);
		if (startsAt < templateStart) continue;
		const zonedDateKey = toEventDateKey(startsAt, timezone) || candidateDateKey;
		if (exclusions.has(candidateDateKey) || exclusions.has(zonedDateKey)) continue;
		results.push({
			starts_at: startsAt.toISOString(),
			ends_at: new Date(startsAt.getTime() + durationMs).toISOString()
		});
	}
	return results;
}

function nthWeekdayOfMonth(year, month, weekday, position) {
	const dates = [];
	const first = new Date(Date.UTC(year, month, 1));
	for (
		let cursor = new Date(first);
		cursor.getUTCMonth() === month;
		cursor = addUtcDays(cursor, 1)
	) {
		if (isoWeekday(cursor) === weekday) dates.push(new Date(cursor));
	}
	if (!dates.length) return null;
	if (position === -1) return dates[dates.length - 1];
	return dates[position - 1] ?? null;
}

function generateMonthlyOccurrences({
	templateStart,
	templateParts,
	timezone,
	durationMs,
	rule,
	horizonDateKey,
	exclusions
}) {
	/** @type {Array<{ starts_at: string, ends_at: string }>} */
	const results = [];
	const startDate = parseDateOnly(rule.starts_on);
	const horizonDate = parseDateOnly(horizonDateKey);
	if (!startDate || !horizonDate) return results;
	const origin = new Date(Date.UTC(startDate.year, startDate.month, 1));
	const horizonMonth = new Date(Date.UTC(horizonDate.year, horizonDate.month, 1));
	const templateCivilDay = new Date(
		Date.UTC(templateParts.year, templateParts.month - 1, templateParts.day)
	);
	const weekdays = rule.by_weekdays.length ? rule.by_weekdays : [isoWeekday(templateCivilDay)];
	const positions = rule.by_set_positions.length ? rule.by_set_positions : [1];
	for (
		let monthCursor = new Date(origin);
		monthCursor <= horizonMonth;
		monthCursor = addUtcMonths(monthCursor, 1)
	) {
		const monthDelta =
			(monthCursor.getUTCFullYear() - origin.getUTCFullYear()) * 12 +
			(monthCursor.getUTCMonth() - origin.getUTCMonth());
		if (monthDelta % rule.interval_count !== 0) continue;
		for (const weekday of weekdays) {
			for (const position of positions) {
				const day = nthWeekdayOfMonth(
					monthCursor.getUTCFullYear(),
					monthCursor.getUTCMonth(),
					weekday,
					position
				);
				if (!day) continue;
				const candidateDateKey = toDateOnlyUtc(day);
				if (candidateDateKey > horizonDateKey) continue;
				const startsAt = buildZonedDateFromCivilParts(
					{
						year: day.getUTCFullYear(),
						month: day.getUTCMonth(),
						day: day.getUTCDate()
					},
					templateParts,
					timezone
				);
				if (startsAt < templateStart) continue;
				const zonedDateKey = toEventDateKey(startsAt, timezone) || candidateDateKey;
				if (exclusions.has(candidateDateKey) || exclusions.has(zonedDateKey)) continue;
				results.push({
					starts_at: startsAt.toISOString(),
					ends_at: new Date(startsAt.getTime() + durationMs).toISOString()
				});
			}
		}
	}
	return results;
}

export function buildOccurrenceSchedule(
	activity,
	recurrenceRule,
	exclusions = [],
	{ now = new Date() } = {}
) {
	const templateStart = new Date(activity.starts_at);
	const templateEnd = new Date(activity.ends_at);
	if (Number.isNaN(templateStart.getTime()) || Number.isNaN(templateEnd.getTime())) return [];
	const durationMs = Math.max(30 * 60_000, templateEnd.getTime() - templateStart.getTime());

	if (!recurrenceRule) {
		return [
			{
				starts_at: templateStart.toISOString(),
				ends_at: new Date(templateStart.getTime() + durationMs).toISOString()
			}
		];
	}

	const timezone = normalizeTimezone(activity.timezone, 'UTC');
	const templateParts = getZonedDateTimeParts(templateStart, timezone);
	const templateDateKey = toEventDateKey(templateStart, timezone) || toDateOnlyUtc(templateStart);
	const untilOn = safeTrim(recurrenceRule.until_on) || null;

	const rule = {
		frequency: safeTrim(recurrenceRule.frequency),
		interval_count: Math.max(1, toInteger(recurrenceRule.interval_count) ?? 1),
		by_weekdays: uniq(
			asArray(recurrenceRule.by_weekdays)
				.map((value) => toInteger(value))
				.filter(Boolean)
		),
		by_set_positions: uniq(
			asArray(recurrenceRule.by_set_positions)
				.map((value) => toInteger(value))
				.filter(Boolean)
		),
		starts_on: safeTrim(recurrenceRule.starts_on) || templateDateKey,
		until_on: untilOn
	};

	const parsedNow = now instanceof Date ? now : new Date(now);
	const effectiveNow = Number.isNaN(parsedNow.getTime()) ? new Date() : parsedNow;
	const horizonBase =
		effectiveNow.getTime() > templateStart.getTime() ? effectiveNow : templateStart;
	const horizonBaseParts = getZonedDateTimeParts(horizonBase, timezone);
	const horizonDateKey =
		rule.until_on && parseDateOnly(rule.until_on)
			? rule.until_on
			: formatDateOnlyParts(
					addCivilMonthsParts(
						{
							year: horizonBaseParts.year,
							month: horizonBaseParts.month - 1,
							day: horizonBaseParts.day
						},
						MAX_OCCURRENCE_MONTHS
					)
				);
	const exclusionDates = new Set();
	for (const exclusion of exclusions) {
		const start = parseDateOnly(exclusion.starts_on);
		const end = parseDateOnly(exclusion.ends_on);
		if (!start || !end) continue;
		for (
			let cursor = new Date(Date.UTC(start.year, start.month, start.day));
			cursor <= new Date(Date.UTC(end.year, end.month, end.day));
			cursor = addUtcDays(cursor, 1)
		) {
			exclusionDates.add(toDateOnlyUtc(cursor));
		}
	}

	const occurrences =
		rule.frequency === 'monthly'
			? generateMonthlyOccurrences({
					templateStart,
					templateParts,
					timezone,
					durationMs,
					rule,
					horizonDateKey,
					exclusions: exclusionDates
				})
			: generateWeeklyOccurrences({
					templateStart,
					templateParts,
					timezone,
					durationMs,
					rule,
					horizonDateKey,
					exclusions: exclusionDates
				});

	return occurrences.sort(
		(a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime()
	);
}

/**
 * @param {any} supabase
 * @param {any} activityEventId
 * @param {Array<Record<string, any>>} schedule
 * @param {{ cutoffStart?: string | Date | null, timezone?: string | null }} [options]
 */
export async function syncActivityOccurrences(
	supabase,
	activityEventId,
	schedule,
	{ cutoffStart = null, timezone = 'UTC' } = {}
) {
	const cutoffIso = cutoffStart ? toZonedIso(cutoffStart, timezone) : null;
	const cutoffEpoch = cutoffIso ? Date.parse(cutoffIso) : Number.NaN;
	const effectiveSchedule = Number.isFinite(cutoffEpoch)
		? asArray(schedule).filter((entry) => {
				const startEpoch = Date.parse(entry?.starts_at);
				return Number.isFinite(startEpoch) && startEpoch >= cutoffEpoch;
			})
		: asArray(schedule);
	let occurrenceQuery = supabase
		.from('activity_occurrences')
		.select('*')
		.eq('activity_event_id', activityEventId)
		.order('starts_at', { ascending: true });
	if (cutoffIso) occurrenceQuery = occurrenceQuery.gte('starts_at', cutoffIso);
	const { data: existingRows, error: existingError } = await occurrenceQuery;
	if (existingError) throw existingError;

	const existing = asArray(existingRows);
	const manualByStart = new Map(
		existing
			.filter((row) => row.status !== 'cancelled' && row.is_generated === false)
			.map((row) => [normalizeOccurrenceStartKey(row.starts_at), row])
	);
	const generatedByStart = new Map(
		existing
			.filter((row) => row.is_generated !== false)
			.map((row) => [normalizeOccurrenceStartKey(row.starts_at), row])
	);
	const wantedStarts = new Set(
		effectiveSchedule.map((entry) => normalizeOccurrenceStartKey(entry.starts_at))
	);

	for (const entry of effectiveSchedule) {
		const startKey = normalizeOccurrenceStartKey(entry.starts_at);
		if (!startKey) continue;
		if (manualByStart.has(startKey)) continue;
		const existingGenerated = generatedByStart.get(startKey);
		const payload = {
			activity_event_id: activityEventId,
			starts_at: entry.starts_at,
			ends_at: entry.ends_at,
			status: 'scheduled',
			is_generated: true,
			updated_at: new Date().toISOString()
		};
		if (existingGenerated) {
			const { error } = await supabase
				.from('activity_occurrences')
				.update(payload)
				.eq('id', existingGenerated.id);
			if (error) throw error;
			continue;
		}
		const { error } = await supabase.from('activity_occurrences').insert(payload);
		if (error) throw error;
	}

	for (const row of existing) {
		const startKey = normalizeOccurrenceStartKey(row.starts_at);
		if (!row.is_generated) continue;
		if (cutoffIso && startKey && startKey < cutoffIso) continue;
		if (wantedStarts.has(startKey)) continue;
		const { error } = await supabase
			.from('activity_occurrences')
			.update({
				status: 'cancelled',
				updated_at: new Date().toISOString()
			})
			.eq('id', row.id);
		if (error) throw error;
	}

	return refreshActivityNextOccurrence(supabase, activityEventId);
}

export async function refreshActivityNextOccurrence(supabase, activityEventId) {
	const nowIso = new Date().toISOString();
	const { data: nextOccurrence, error: nextError } = await supabase
		.from('activity_occurrences')
		.select('starts_at, ends_at')
		.eq('activity_event_id', activityEventId)
		.eq('status', 'scheduled')
		.gte('starts_at', nowIso)
		.order('starts_at', { ascending: true })
		.limit(1)
		.maybeSingle();
	if (nextError) throw nextError;

	const fallbackOccurrence =
		nextOccurrence ||
		(
			await supabase
				.from('activity_occurrences')
				.select('starts_at, ends_at')
				.eq('activity_event_id', activityEventId)
				.eq('status', 'scheduled')
				.order('starts_at', { ascending: true })
				.limit(1)
				.maybeSingle()
		).data ||
		null;

	const { error: updateError } = await supabase
		.from('activity_events')
		.update({
			next_occurrence_start: fallbackOccurrence?.starts_at ?? null,
			next_occurrence_end: fallbackOccurrence?.ends_at ?? null,
			updated_at: new Date().toISOString()
		})
		.eq('id', activityEventId);
	if (updateError) throw updateError;
}

async function fetchPagedMaintenanceRows(buildPageQuery) {
	const rows = [];
	let offset = 0;

	while (rows.length < RIDES_SAFETY_CEILING) {
		const remaining = RIDES_SAFETY_CEILING - rows.length;
		const pageSize = Math.min(RIDES_CHUNK_SIZE, remaining);
		const { data, error } = await buildPageQuery(offset, offset + pageSize - 1);
		if (error) throw error;

		const batch = asArray(data);
		rows.push(...batch);
		if (batch.length < pageSize) break;
		offset += batch.length;
	}

	return rows;
}

function pickEarliestScheduledOccurrence(occurrences, nowEpoch) {
	let earliest = null;
	let earliestEpoch = Number.POSITIVE_INFINITY;

	for (const occurrence of asArray(occurrences)) {
		if (!occurrence || occurrence.status !== 'scheduled' || !occurrence.starts_at) continue;
		const startEpoch = Date.parse(occurrence.starts_at);
		if (!Number.isFinite(startEpoch) || startEpoch < nowEpoch) continue;
		if (startEpoch < earliestEpoch) {
			earliestEpoch = startEpoch;
			earliest = occurrence;
		}
	}

	return earliest;
}

export async function maintainRecurringRideOccurrences(supabase, { now = new Date() } = {}) {
	if (!supabase) {
		return {
			extendedSeries: 0,
			insertedOccurrences: 0,
			syncedNextOccurrences: 0
		};
	}

	const parsedNow = now instanceof Date ? now : new Date(now);
	const effectiveNow = Number.isNaN(parsedNow.getTime()) ? new Date() : parsedNow;
	const nowIso = effectiveNow.toISOString();
	const nowEpoch = effectiveNow.getTime();
	const updatedIso = new Date().toISOString();

	let extendedSeries = 0;
	let insertedOccurrences = 0;
	let syncedNextOccurrences = 0;
	const syncedActivityIds = new Set();

	const openEndedRules = await fetchPagedMaintenanceRows((from, to) =>
		supabase
			.from('activity_recurrence_rules')
			.select(
				`
				activity_event_id,
				frequency,
				interval_count,
				by_weekdays,
				by_set_positions,
				starts_on,
				until_on,
				activity:activity_events!inner(
					id,
					activity_type,
					status,
					timezone,
					starts_at,
					ends_at,
					next_occurrence_start,
					next_occurrence_end
				)
			`
			)
			.is('until_on', null)
			.eq('activity.activity_type', 'ride')
			.in('activity.status', ['published', 'draft'])
			.order('activity_event_id', { ascending: true })
			.range(from, to)
	);

	const openActivityIds = uniq(
		openEndedRules
			.map((rule) => {
				const activity = Array.isArray(rule?.activity) ? rule.activity[0] : rule?.activity;
				return safeTrim(activity?.id || rule?.activity_event_id);
			})
			.filter(Boolean)
	);

	const exclusionsByActivityId = new Map();
	for (let index = 0; index < openActivityIds.length; index += RIDES_CHUNK_SIZE) {
		const chunkIds = openActivityIds.slice(index, index + RIDES_CHUNK_SIZE);
		const { data: exclusionRows, error: exclusionError } = await supabase
			.from('activity_recurrence_exclusions')
			.select('activity_event_id,starts_on,ends_on')
			.in('activity_event_id', chunkIds);
		if (exclusionError) throw exclusionError;
		for (const row of asArray(exclusionRows)) {
			const activityId = safeTrim(row?.activity_event_id);
			if (!activityId) continue;
			if (!exclusionsByActivityId.has(activityId)) {
				exclusionsByActivityId.set(activityId, []);
			}
			exclusionsByActivityId.get(activityId)?.push(row);
		}
	}

	for (const rule of openEndedRules) {
		const activity = Array.isArray(rule?.activity) ? rule.activity[0] : rule?.activity;
		if (!activity?.id) continue;
		const exclusions = exclusionsByActivityId.get(String(activity.id)) ?? [];
		const desiredFuture = buildOccurrenceSchedule(activity, rule, exclusions, {
			now: effectiveNow
		}).filter((entry) => {
			const startEpoch = Date.parse(entry.starts_at);
			return Number.isFinite(startEpoch) && startEpoch >= nowEpoch;
		});
		if (!desiredFuture.length) continue;

		const { data: existingRows, error: existingError } = await supabase
			.from('activity_occurrences')
			.select('id,starts_at,ends_at,status,is_generated')
			.eq('activity_event_id', activity.id)
			.gte('starts_at', nowIso)
			.order('starts_at', { ascending: true });
		if (existingError) throw existingError;

		const existingFuture = asArray(existingRows);
		const existingStartKeys = new Set(
			existingFuture.map((row) => normalizeOccurrenceStartKey(row.starts_at)).filter(Boolean)
		);
		const missingEntries = desiredFuture.filter((entry) => {
			const startKey = normalizeOccurrenceStartKey(entry.starts_at);
			return startKey && !existingStartKeys.has(startKey);
		});

		if (missingEntries.length) {
			const rowsToInsert = missingEntries.map((entry) => ({
				activity_event_id: activity.id,
				starts_at: entry.starts_at,
				ends_at: entry.ends_at,
				status: 'scheduled',
				is_generated: true,
				updated_at: updatedIso
			}));
			const { error: insertError } = await supabase
				.from('activity_occurrences')
				.insert(rowsToInsert);
			if (insertError) throw insertError;
			extendedSeries += 1;
			insertedOccurrences += rowsToInsert.length;
		}

		const combinedFuture = [
			...existingFuture,
			...missingEntries.map((entry) => ({
				starts_at: entry.starts_at,
				ends_at: entry.ends_at,
				status: 'scheduled'
			}))
		];
		const earliestScheduled = pickEarliestScheduledOccurrence(combinedFuture, nowEpoch);
		if (earliestScheduled) {
			const currentStartKey = normalizeOccurrenceStartKey(activity.next_occurrence_start);
			const currentEndKey = normalizeOccurrenceStartKey(activity.next_occurrence_end);
			const targetStartKey = normalizeOccurrenceStartKey(earliestScheduled.starts_at);
			const targetEndKey = normalizeOccurrenceStartKey(earliestScheduled.ends_at);
			if (currentStartKey !== targetStartKey || currentEndKey !== targetEndKey) {
				const { error: syncError } = await supabase
					.from('activity_events')
					.update({
						next_occurrence_start: earliestScheduled.starts_at,
						next_occurrence_end: earliestScheduled.ends_at ?? null,
						updated_at: updatedIso
					})
					.eq('id', activity.id);
				if (syncError) throw syncError;
				syncedNextOccurrences += 1;
				syncedActivityIds.add(String(activity.id));
			}
		}
	}

	const buildStaleEventsQuery = (applyStaleFilter) =>
		fetchPagedMaintenanceRows((from, to) =>
			applyStaleFilter(
				supabase
					.from('activity_events')
					.select(
						`
						id,
						next_occurrence_start,
						next_occurrence_end,
						upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status)
					`
					)
					.eq('activity_type', 'ride')
					.in('status', ['published', 'draft'])
					.eq('upcoming_occurrences.status', 'scheduled')
					.gte('upcoming_occurrences.starts_at', nowIso)
					.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
					.limit(1, { referencedTable: 'upcoming_occurrences' })
			)
				.order('id', { ascending: true })
				.range(from, to)
		);

	const [pastStaleEvents, nullStaleEvents] = await Promise.all([
		buildStaleEventsQuery((query) => query.lt('next_occurrence_start', nowIso)),
		buildStaleEventsQuery((query) => query.is('next_occurrence_start', null))
	]);

	for (const eventRow of [...pastStaleEvents, ...nullStaleEvents]) {
		const activityId = safeTrim(eventRow?.id);
		if (!activityId || syncedActivityIds.has(activityId)) continue;
		const earliestScheduled = pickEarliestScheduledOccurrence(
			eventRow.upcoming_occurrences,
			nowEpoch
		);
		if (!earliestScheduled) continue;

		const currentStartKey = normalizeOccurrenceStartKey(eventRow.next_occurrence_start);
		const currentEndKey = normalizeOccurrenceStartKey(eventRow.next_occurrence_end);
		const targetStartKey = normalizeOccurrenceStartKey(earliestScheduled.starts_at);
		const targetEndKey = normalizeOccurrenceStartKey(earliestScheduled.ends_at);
		if (currentStartKey === targetStartKey && currentEndKey === targetEndKey) continue;

		const { error: updateError } = await supabase
			.from('activity_events')
			.update({
				next_occurrence_start: earliestScheduled.starts_at,
				next_occurrence_end: earliestScheduled.ends_at ?? null,
				updated_at: updatedIso
			})
			.eq('id', activityId);
		if (updateError) throw updateError;
		syncedActivityIds.add(activityId);
		syncedNextOccurrences += 1;
	}

	return {
		extendedSeries,
		insertedOccurrences,
		syncedNextOccurrences
	};
}

export async function loadRideLookups(supabase) {
	const [
		{ data: difficultyLevels, error: difficultyError },
		{ data: disciplines, error: disciplinesError }
	] = await Promise.all([
		supabase.from('ride_difficulty_levels').select('*').order('sort_order', { ascending: true }),
		supabase.from('riding_disciplines').select('id,name,slug,description').order('name', {
			ascending: true
		})
	]);
	if (difficultyError) throw difficultyError;
	if (disciplinesError) throw disciplinesError;
	return {
		difficultyLevels: asArray(difficultyLevels),
		disciplines: asArray(disciplines)
	};
}

async function loadActivityHosts(
	supabase,
	activityEventId,
	{ includePrivateProfiles = false } = {}
) {
	const { data, error } = await supabase
		.from('activity_hosts')
		.select('activity_event_id,user_id,created_at')
		.eq('activity_event_id', activityEventId)
		.order('created_at', { ascending: true });
	if (error) throw error;

	const rows = asArray(data);
	const userIds = uniq(rows.map((row) => row.user_id).filter(Boolean));
	if (!userIds.length) return rows.map((row) => ({ ...row, profile: null }));

	const { data: profiles, error: profileError } = await supabase
		.from(includePrivateProfiles ? 'profiles' : 'public_profiles')
		.select(includePrivateProfiles ? 'user_id,full_name,email' : 'user_id,full_name')
		.in('user_id', userIds);
	if (profileError) throw profileError;

	const profileMap = new Map(asArray(profiles).map((profile) => [profile.user_id, profile]));
	return rows.map((row) => ({
		...row,
		profile: profileMap.get(row.user_id) ?? null
	}));
}

async function loadGroupManagers(supabase, groupId, { includePrivateProfiles = false } = {}) {
	if (!supabase || !groupId) return [];
	const { data: members, error } = await supabase
		.from('group_members')
		.select('user_id,role')
		.eq('group_id', groupId)
		.in('role', ['owner', 'admin']);
	if (error) throw error;

	const rows = asArray(members);
	const userIds = uniq(rows.map((row) => row.user_id).filter(Boolean));
	if (!userIds.length) return rows.map((row) => ({ ...row, profile: null }));

	const { data: profiles, error: profileError } = await supabase
		.from(includePrivateProfiles ? 'profiles' : 'public_profiles')
		.select(includePrivateProfiles ? 'user_id,full_name,email' : 'user_id,full_name')
		.in('user_id', userIds);
	if (profileError) throw profileError;

	const profileMap = new Map(asArray(profiles).map((profile) => [profile.user_id, profile]));
	return rows.map((row) => ({ ...row, profile: profileMap.get(row.user_id) ?? null }));
}

function mapProfileSummary(profile) {
	return {
		userId: profile?.user_id ?? null,
		fullName: safeTrim(profile?.full_name) || null,
		email: safeTrim(profile?.email) || null
	};
}

function buildRsvpSummary(rsvp) {
	return {
		id: rsvp.id,
		status: rsvp.status,
		participantName: rsvp.participant_name,
		createdAt: rsvp.created_at,
		...(rsvp.user_id
			? {
					userId: rsvp.user_id,
					participantEmail: rsvp.participant_email,
					participantPhone: rsvp.participant_phone,
					cancelledAt: rsvp.cancelled_at
				}
			: {})
	};
}

async function loadRideRsvps(supabase, activityId, { privateRsvps, rsvpViewerId }) {
	const query = () =>
		supabase
			.from('activity_rsvps')
			.select('*')
			.eq('activity_event_id', activityId)
			.order('created_at', { ascending: true });
	if (privateRsvps) return query();
	if (rsvpViewerId === undefined) return { data: [], error: null };

	const [published, own] = await Promise.all([
		supabase.rpc('list_public_ride_participants', { target_activity_event_id: activityId }),
		rsvpViewerId ? query().eq('user_id', rsvpViewerId) : { data: [], error: null }
	]);
	if (own.error) return own;

	let publicRows = published.data;
	if (published.error?.code === 'PGRST202' || published.error?.code === '42883') {
		// Until the matching database migration is applied, project the old public rows here.
		const legacy = await query().eq('status', 'going');
		if (legacy.error) return legacy;
		publicRows = legacy.data;
	} else if (published.error) {
		return published;
	}

	const rows = new Map(
		asArray(publicRows).map((rsvp) => [
			rsvp.id,
			{
				id: rsvp.id,
				activity_occurrence_id: rsvp.activity_occurrence_id,
				status: 'going',
				participant_name:
					rsvp.participant_name?.trim() &&
					!rsvp.participant_name.includes('@') &&
					rsvp.participant_name.trim() !== rsvp.participant_phone?.trim()
						? rsvp.participant_name
						: 'Rider',
				created_at: rsvp.created_at
			}
		])
	);
	for (const rsvp of asArray(own.data)) rows.set(rsvp.id, rsvp);
	return { data: [...rows.values()], error: null };
}

async function loadRideRecord(
	supabase,
	filters,
	{
		includeTemplates = false,
		includePrivateProfiles = false,
		includePrivateRsvps = false,
		rsvpViewerId = undefined,
		serviceSupabase = undefined
	} = {}
) {
	let query = supabase.from('activity_events').select(ACTIVITY_SELECT).eq('activity_type', 'ride');
	for (const [key, value] of Object.entries(filters)) {
		query = query.eq(key, value);
	}
	const { data: activity, error: activityError } = await query.maybeSingle();
	if (activityError) throw activityError;
	if (!activity) return null;
	const shouldCheckManage = Boolean(rsvpViewerId) || Boolean(includePrivateProfiles);
	const canManageRsvps = shouldCheckManage
		? await canManageActivity(supabase, activity.id).catch(() => false)
		: false;
	const allowPrivateProfiles = Boolean(includePrivateProfiles && canManageRsvps);
	const managerClient =
		canManageRsvps && activity.host_group_id
			? (serviceSupabase ?? getActivityServiceClient())
			: null;

	const [
		{ data: rideDetails, error: rideDetailsError },
		{ data: occurrences, error: occurrencesError },
		{ data: recurrenceRule, error: recurrenceError },
		{ data: exclusions, error: exclusionsError },
		{ data: difficultyLinks, error: difficultyLinksError },
		{ data: disciplineLinks, error: disciplineLinksError },
		{ data: rsvps, error: rsvpsError },
		hosts,
		groupManagers,
		templatesResult
	] = await Promise.all([
		supabase.from('ride_details').select('*').eq('activity_event_id', activity.id).maybeSingle(),
		supabase
			.from('activity_occurrences')
			.select('*')
			.eq('activity_event_id', activity.id)
			.order('starts_at', { ascending: true }),
		supabase
			.from('activity_recurrence_rules')
			.select('*')
			.eq('activity_event_id', activity.id)
			.maybeSingle(),
		supabase
			.from('activity_recurrence_exclusions')
			.select('*')
			.eq('activity_event_id', activity.id)
			.order('starts_on', { ascending: true }),
		supabase
			.from('activity_x_ride_difficulty_levels')
			.select('difficulty_level_id,level:ride_difficulty_levels(*)')
			.eq('activity_event_id', activity.id),
		supabase
			.from('activity_x_riding_disciplines')
			.select('riding_discipline_id,discipline:riding_disciplines(*)')
			.eq('activity_event_id', activity.id),
		loadRideRsvps(supabase, activity.id, {
			privateRsvps: includePrivateRsvps || canManageRsvps,
			rsvpViewerId
		}),
		loadActivityHosts(supabase, activity.id, { includePrivateProfiles: allowPrivateProfiles }),
		canManageRsvps && activity.host_group_id
			? loadGroupManagers(managerClient, activity.host_group_id, {
					includePrivateProfiles: allowPrivateProfiles
				})
			: Promise.resolve([]),
		includeTemplates
			? supabase
					.from('activity_email_templates')
					.select('*')
					.eq('activity_event_id', activity.id)
					.order('created_at', { ascending: true })
			: Promise.resolve({ data: [], error: null })
	]);

	if (rideDetailsError) throw rideDetailsError;
	if (occurrencesError) throw occurrencesError;
	if (recurrenceError) throw recurrenceError;
	if (exclusionsError) throw exclusionsError;
	if (difficultyLinksError) throw difficultyLinksError;
	if (disciplineLinksError) throw disciplineLinksError;
	if (rsvpsError) throw rsvpsError;
	if (templatesResult?.error) throw templatesResult.error;

	const occurrenceRows = asArray(occurrences);
	const rsvpRows = asArray(rsvps);
	const rsvpsByOccurrenceId = new Map();
	for (const rsvp of rsvpRows) {
		const key = safeTrim(rsvp.activity_occurrence_id);
		if (!key) continue;
		if (!rsvpsByOccurrenceId.has(key)) rsvpsByOccurrenceId.set(key, []);
		rsvpsByOccurrenceId.get(key)?.push(buildRsvpSummary(rsvp));
	}

	const projectedRecord = projectLoadedRideRecord({
		activity,
		rideDetails,
		occurrenceRows,
		rsvpsByOccurrenceId,
		formatOccurrenceTitle,
		includeTemplates
	});

	return {
		activity: projectedRecord.activity,
		canManageRsvps,
		rideDetails: projectedRecord.rideDetails,
		occurrences: projectedRecord.occurrences,
		recurrenceRule: recurrenceRule ?? null,
		exclusions: asArray(exclusions),
		difficultyLevels: asArray(difficultyLinks)
			.map((entry) => entry.level)
			.filter(Boolean),
		ridingDisciplines: asArray(disciplineLinks)
			.map((entry) => entry.discipline)
			.filter(Boolean),
		hosts: asArray(hosts).map((host) => ({
			userId: host.user_id,
			profile: mapProfileSummary(host.profile)
		})),
		groupManagers: asArray(groupManagers).map((manager) => ({
			userId: manager.user_id,
			role: manager.role,
			profile: mapProfileSummary(manager.profile)
		})),
		emailTemplates: asArray(templatesResult?.data)
	};
}

export async function loadRideBySlug(supabase, slug, options = {}) {
	return loadRideRecord(supabase, { slug }, options);
}

export async function loadRideById(supabase, id, options = {}) {
	return loadRideRecord(supabase, { id }, options);
}

/**
 * @param {any} supabase
 * @param {any} activityEventId
 * @param {{ difficultyLevelIds?: any[], ridingDisciplineIds?: any[], emailTemplates?: any[], hostIds?: any[] }} [options]
 */
export async function upsertActivityRelations(
	supabase,
	activityEventId,
	{
		difficultyLevelIds = [],
		ridingDisciplineIds = [],
		emailTemplates = [],
		hostIds = undefined
	} = {}
) {
	await supabase
		.from('activity_x_ride_difficulty_levels')
		.delete()
		.eq('activity_event_id', activityEventId);
	if (difficultyLevelIds.length) {
		const { error } = await supabase.from('activity_x_ride_difficulty_levels').insert(
			difficultyLevelIds.map((difficultyLevelId) => ({
				activity_event_id: activityEventId,
				difficulty_level_id: difficultyLevelId
			}))
		);
		if (error) throw error;
	}

	await supabase
		.from('activity_x_riding_disciplines')
		.delete()
		.eq('activity_event_id', activityEventId);
	if (ridingDisciplineIds.length) {
		const { error } = await supabase.from('activity_x_riding_disciplines').insert(
			ridingDisciplineIds.map((ridingDisciplineId) => ({
				activity_event_id: activityEventId,
				riding_discipline_id: ridingDisciplineId
			}))
		);
		if (error) throw error;
	}

	if (Array.isArray(hostIds)) {
		const uniqueHostIds = uniq(hostIds.map((id) => safeTrim(id)).filter(Boolean));
		if (!uniqueHostIds.length) {
			const { error } = await supabase
				.from('activity_hosts')
				.delete()
				.eq('activity_event_id', activityEventId);
			if (error) throw error;
		} else {
			const { data: existingHosts, error: existingHostsError } = await supabase
				.from('activity_hosts')
				.select('user_id')
				.eq('activity_event_id', activityEventId);
			if (existingHostsError) throw existingHostsError;

			const existingIds = new Set(
				asArray(existingHosts)
					.map((row) => safeTrim(row?.user_id))
					.filter(Boolean)
			);
			const wantedIds = new Set(uniqueHostIds);
			const toInsert = uniqueHostIds.filter((userId) => !existingIds.has(userId));
			const toRemove = Array.from(existingIds).filter((userId) => !wantedIds.has(userId));

			if (toInsert.length) {
				const { error } = await supabase.from('activity_hosts').insert(
					toInsert.map((userId) => ({
						activity_event_id: activityEventId,
						user_id: userId
					}))
				);
				if (error) throw error;
			}

			for (const removedUserId of toRemove) {
				const { error } = await supabase
					.from('activity_hosts')
					.delete()
					.eq('activity_event_id', activityEventId)
					.eq('user_id', removedUserId);
				if (error) throw error;
			}
		}
	}

	await supabase.from('activity_email_templates').delete().eq('activity_event_id', activityEventId);
	if (emailTemplates.length) {
		const { error } = await supabase.from('activity_email_templates').insert(
			emailTemplates.map((template) => ({
				activity_event_id: activityEventId,
				template_type: template.templateType,
				name: template.name,
				send_offset_minutes: template.sendOffsetMinutes,
				subject: template.subject,
				body: template.body,
				is_active: template.isActive
			}))
		);
		if (error) throw error;
	}
}

/**
 * Build a non-destructive `activity_occurrences` update patch that normalizes timestamps
 * in the venue timezone and retains existing coordinates unless the location is changed or cleared.
 * @param {Record<string, any>} occurrence
 * @param {Record<string, any>} [payload]
 * @param {string | null | undefined} [timezone]
 */
export function buildOccurrencePatch(occurrence, payload = {}, timezone = 'UTC') {
	const canonicalTz = normalizeTimezone(timezone, 'UTC');
	const hasTitleOverride = 'titleOverride' in payload || 'title_override' in payload;
	const rawStartsAt = payload.startsAt ?? payload.starts_at;
	const rawEndsAt = payload.endsAt ?? payload.ends_at;
	const nextStartsAt =
		rawStartsAt !== undefined && rawStartsAt !== null && safeTrim(rawStartsAt) !== ''
			? toZonedIso(rawStartsAt, canonicalTz)
			: occurrence.starts_at;
	const nextEndsAt =
		rawEndsAt !== undefined && rawEndsAt !== null && safeTrim(rawEndsAt) !== ''
			? toZonedIso(rawEndsAt, canonicalTz)
			: occurrence.ends_at;
	if (!nextStartsAt || !nextEndsAt) {
		return { patch: null, error: 'Valid occurrence start and end times are required.' };
	}

	const resolveLocationOverride = (
		/** @type {'start' | 'end'} */ prefix,
		/** @type {string | null} */ existingName,
		/** @type {string | null} */ existingAddress,
		/** @type {number | null} */ existingLat,
		/** @type {number | null} */ existingLng
	) => {
		const camelName = `${prefix}LocationName`;
		const snakeName = `${prefix}_location_name`;
		const camelAddr = `${prefix}LocationAddress`;
		const snakeAddr = `${prefix}_location_address`;
		const camelLat = `${prefix}Latitude`;
		const snakeLat = `${prefix}_latitude`;
		const camelLng = `${prefix}Longitude`;
		const snakeLng = `${prefix}_longitude`;

		const hasName = camelName in payload || snakeName in payload;
		const hasAddr = camelAddr in payload || snakeAddr in payload;
		const hasLat = camelLat in payload || snakeLat in payload;
		const hasLng = camelLng in payload || snakeLng in payload;

		const prevName = safeTrim(existingName) || null;
		const prevAddr = safeTrim(existingAddress) || null;
		const nextName = hasName
			? safeTrim(payload[camelName] ?? payload[snakeName]) || null
			: prevName;
		const nextAddr = hasAddr
			? safeTrim(payload[camelAddr] ?? payload[snakeAddr]) || null
			: prevAddr;

		const locationEmptied = !nextName && !nextAddr && (hasName || hasAddr);
		const locationTextChanged =
			(hasName && nextName !== prevName) || (hasAddr && nextAddr !== prevAddr);

		let nextLat = existingLat ?? null;
		let nextLng = existingLng ?? null;

		if (locationEmptied || (!nextName && !nextAddr && !hasLat && !hasLng)) {
			nextLat = null;
			nextLng = null;
		} else if (hasLat || hasLng) {
			nextLat = toNumber(payload[camelLat] ?? payload[snakeLat]);
			nextLng = toNumber(payload[camelLng] ?? payload[snakeLng]);
		} else if (locationTextChanged) {
			nextLat = null;
			nextLng = null;
		}

		return {
			name: nextName,
			address: nextAddr,
			latitude: nextLat,
			longitude: nextLng
		};
	};

	const startLoc = resolveLocationOverride(
		'start',
		occurrence.start_location_name,
		occurrence.start_location_address,
		occurrence.start_latitude,
		occurrence.start_longitude
	);
	const endLoc = resolveLocationOverride(
		'end',
		occurrence.end_location_name,
		occurrence.end_location_address,
		occurrence.end_latitude,
		occurrence.end_longitude
	);

	return {
		error: null,
		patch: {
			title_override: hasTitleOverride
				? safeTrim(payload.titleOverride ?? payload.title_override) || null
				: (occurrence.title_override ?? null),
			starts_at: nextStartsAt,
			ends_at: nextEndsAt,
			status: safeTrim(payload.status) || occurrence.status,
			start_location_name: startLoc.name,
			start_location_address: startLoc.address,
			start_latitude: startLoc.latitude,
			start_longitude: startLoc.longitude,
			end_location_name: endLoc.name,
			end_location_address: endLoc.address,
			end_latitude: endLoc.latitude,
			end_longitude: endLoc.longitude,
			is_generated: false,
			updated_at: new Date().toISOString()
		}
	};
}

export function buildOccurrenceView(activity, rideDetails, occurrence) {
	const occStartCoords = sanitizeCoordinatePair(
		occurrence.start_latitude,
		occurrence.start_longitude
	);
	const actStartCoords = sanitizeCoordinatePair(activity.start_latitude, activity.start_longitude);
	const startCoords =
		occStartCoords.latitude !== null && occStartCoords.longitude !== null
			? occStartCoords
			: actStartCoords;

	const occEndCoords = sanitizeCoordinatePair(occurrence.end_latitude, occurrence.end_longitude);
	const detailsEndCoords = sanitizeCoordinatePair(
		rideDetails?.end_latitude,
		rideDetails?.end_longitude
	);
	const endCoords =
		occEndCoords.latitude !== null && occEndCoords.longitude !== null
			? occEndCoords
			: detailsEndCoords;

	return {
		id: occurrence.id,
		title: formatOccurrenceTitle(activity, occurrence),
		startsAt: occurrence.starts_at,
		endsAt: occurrence.ends_at,
		status: occurrence.status,
		startLocationName: safeTrim(occurrence.start_location_name) || activity.start_location_name,
		startLocationAddress:
			safeTrim(occurrence.start_location_address) || activity.start_location_address || '',
		startLatitude: startCoords.latitude,
		startLongitude: startCoords.longitude,
		endLocationName: safeTrim(occurrence.end_location_name) || rideDetails?.end_location_name || '',
		endLocationAddress:
			safeTrim(occurrence.end_location_address) || rideDetails?.end_location_address || '',
		endLatitude: endCoords.latitude,
		endLongitude: endCoords.longitude
	};
}

function renderTemplateLine(value) {
	return safeTrim(value) ? `${value}` : '';
}

export function renderRideEmailTemplate(templateText, context) {
	let output = safeTrim(templateText);
	const hasExplicitFinishToken =
		output.includes('{{end_location}}') ||
		output.includes('{{finish_location}}') ||
		output.includes('{{finish_line}}');
	const finishLine = renderTemplateLine(context.finishLine);
	if (!hasExplicitFinishToken && finishLine && output.includes('{{start_location}}')) {
		output = output.replace(
			/^.*\{\{start_location\}\}.*$/m,
			(matchedLine) => `${matchedLine}\n${finishLine}`
		);
	}

	const replacements = {
		'{{ride_title}}': context.rideTitle,
		'{{ride_date}}': context.rideDate,
		'{{ride_time}}': context.rideTime,
		'{{start_location}}': context.startLocation,
		'{{end_location}}': context.endLocation ?? '',
		'{{finish_location}}': context.finishLocation ?? context.endLocation ?? '',
		'{{finish_line}}': finishLine,
		'{{participant_name}}': context.participantName,
		'{{ride_url}}': context.rideUrl,
		'{{pace_line}}': renderTemplateLine(context.paceLine),
		'{{distance_line}}': renderTemplateLine(context.distanceLine),
		'{{waiver_line}}': renderTemplateLine(context.waiverLine)
	};

	for (const [token, replacement] of Object.entries(replacements)) {
		output = output.split(token).join(replacement ?? '');
	}
	return output.replace(/\n{3,}/g, '\n\n').trim();
}

export function formatRideDateTimeRange(startsAt, endsAt, timezone = 'UTC') {
	const start = new Date(startsAt);
	const end = new Date(endsAt);
	if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
		return { rideDate: '', rideTime: '' };
	}
	const canonicalTz = normalizeTimezone(timezone, 'UTC');
	const dateFormatter = new Intl.DateTimeFormat('en-US', {
		timeZone: canonicalTz,
		weekday: 'short',
		month: 'short',
		day: 'numeric'
	});
	const timeFormatter = new Intl.DateTimeFormat('en-US', {
		timeZone: canonicalTz,
		hour: 'numeric',
		minute: '2-digit'
	});
	return {
		rideDate: dateFormatter.format(start),
		rideTime: `${timeFormatter.format(start)} - ${timeFormatter.format(end)}`
	};
}

export function buildRideReminderContext({ activity, rideDetails, occurrence, rsvp, rideUrl }) {
	const { rideDate, rideTime } = formatRideDateTimeRange(
		occurrence.starts_at,
		occurrence.ends_at,
		activity.timezone
	);
	const startLocation =
		eventLocation(
			safeTrim(occurrence?.start_location_name) || safeTrim(activity?.start_location_name),
			safeTrim(occurrence?.start_location_address) || safeTrim(activity?.start_location_address)
		) || safeTrim(activity?.start_location_name);
	const endLocation = eventLocation(
		safeTrim(occurrence?.end_location_name) || safeTrim(rideDetails?.end_location_name),
		safeTrim(occurrence?.end_location_address) || safeTrim(rideDetails?.end_location_address)
	);
	return {
		rideTitle: formatOccurrenceTitle(activity, occurrence),
		rideDate,
		rideTime,
		startLocation,
		endLocation,
		finishLocation: endLocation,
		finishLine: endLocation ? `Finish: ${endLocation}` : '',
		participantName: rsvp.participant_name,
		rideUrl,
		paceLine: rideDetails?.pace_notes ? `Pace: ${rideDetails.pace_notes}` : '',
		distanceLine: rideDetails?.estimated_distance_miles
			? `Distance: ${rideDetails.estimated_distance_miles} miles`
			: '',
		waiverLine: rideDetails?.waiver_required ? 'A waiver is required before the ride.' : ''
	};
}

export function buildRideSmsReminderBody({ activity, rideDetails, occurrence, when, detailsUrl }) {
	const clean = (/** @type {unknown} */ value, /** @type {number} */ max) =>
		String(value || '')
			.trim()
			.replace(/\s+/g, ' ')
			.slice(0, max);
	const title = clean(occurrence?.title_override || activity?.title, 90) || 'your ride';
	const location = clean(
		occurrence?.start_location_name ||
			occurrence?.start_location_address ||
			activity?.start_location_name ||
			activity?.start_location_address,
		80
	);
	const finish = clean(
		occurrence?.end_location_name ||
			occurrence?.end_location_address ||
			rideDetails?.end_location_name ||
			rideDetails?.end_location_address,
		80
	);
	const locationLine = location ? ` Meet: ${location}.` : '';
	const finishLine = finish ? ` Finish: ${finish}.` : '';
	return `3FP: Reminder for ${title} on ${when}.${locationLine}${finishLine} Details: ${detailsUrl}`;
}

export async function getCronSecretVerifier(secretName, providedSecret) {
	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase || !providedSecret) return false;
	const { data, error } = await serviceSupabase.rpc('verify_internal_cron_secret', {
		secret_name: secretName,
		provided_secret: providedSecret
	});
	if (error) {
		console.error('Unable to verify internal cron secret', error);
		return false;
	}
	return Boolean(data);
}
