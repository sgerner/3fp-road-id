import { toEventDateKey } from '#lib/calendar/monthGrid.js';
import {
	getZonedDateTimeParts,
	resolveCivilDateTimeToUtcDate
} from '#lib/calendar/zonedDateTime.js';
import { safeTrim, toInteger } from '#lib/server/ridePayload.js';
import { normalizeTimezone } from '#lib/server/timezones.js';

export const MAX_OCCURRENCE_MONTHS = 18;

function asArray(value) {
	return Array.isArray(value) ? value : [];
}

function uniq(values) {
	return Array.from(new Set(values.filter((value) => value !== null && value !== undefined)));
}

export function toDateOnlyUtc(value) {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(
		date.getUTCDate()
	).padStart(2, '0')}`;
}

export function parseDateOnly(value) {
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

export function isoWeekday(date) {
	const day = date.getUTCDay();
	return day === 0 ? 7 : day;
}

function startOfUtcDay(date) {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function addUtcDays(date, days) {
	const next = new Date(date);
	next.setUTCDate(next.getUTCDate() + days);
	return next;
}

function addUtcMonths(date, months) {
	const next = new Date(date);
	next.setUTCMonth(next.getUTCMonth() + months);
	return next;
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
