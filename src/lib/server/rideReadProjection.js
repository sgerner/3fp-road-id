import { sanitizeStorageMediaUrlList } from '#lib/media/storageUrls.js';
import { normalizeRideImageAltByUrl } from '#lib/rides/editorHelpers.js';
import {
	AU_STATES,
	CA_PROVINCES,
	US_STATES,
	normalizeCountryCode,
	normalizeRegionCode
} from './visitorLocation.js';

export const US_TIMEZONE_POSTGREST_OR = [
	'timezone.ilike.America/%',
	'timezone.eq.Pacific/Guam',
	'timezone.eq.Pacific/Honolulu',
	'timezone.eq.Pacific/Pago_Pago',
	'timezone.eq.Pacific/Saipan',
	'timezone.ilike.US/%'
].join(',');

export const US_TERRITORY_COUNTRY_CODES = new Set(['AS', 'GU', 'MP', 'PR', 'VI', 'UM']);

export function isUsOrTerritoryCountryCode(rawCountry) {
	const code = normalizeCountryCode(rawCountry);
	return code === 'US' || US_TERRITORY_COUNTRY_CODES.has(code);
}

const NO_DROP_TEXT_RE = /\bno[\s-]+drop\b/i;

/** @internal */
export const US_IANA_TIMEZONES = new Set([
	'America/Adak',
	'America/Anchorage',
	'America/Atka',
	'America/Boise',
	'America/Chicago',
	'America/Denver',
	'America/Detroit',
	'America/Fort_Wayne',
	'America/Indiana/Indianapolis',
	'America/Indiana/Knox',
	'America/Indiana/Marengo',
	'America/Indiana/Petersburg',
	'America/Indiana/Tell_City',
	'America/Indiana/Vevay',
	'America/Indiana/Vincennes',
	'America/Indiana/Winamac',
	'America/Indianapolis',
	'America/Juneau',
	'America/Kentucky/Louisville',
	'America/Kentucky/Monticello',
	'America/Knox_IN',
	'America/Los_Angeles',
	'America/Louisville',
	'America/Menominee',
	'America/Metlakatla',
	'America/New_York',
	'America/Nome',
	'America/North_Dakota/Beulah',
	'America/North_Dakota/Center',
	'America/North_Dakota/New_Salem',
	'America/Phoenix',
	'America/Puerto_Rico',
	'America/Shiprock',
	'America/Sitka',
	'America/St_Thomas',
	'America/Yakutat',
	'Pacific/Guam',
	'Pacific/Honolulu',
	'Pacific/Pago_Pago',
	'Pacific/Saipan',
	'US/Alaska',
	'US/Aleutian',
	'US/Arizona',
	'US/Central',
	'US/East-Indiana',
	'US/Eastern',
	'US/Hawaii',
	'US/Indiana-Starke',
	'US/Michigan',
	'US/Mountain',
	'US/Pacific',
	'US/Samoa'
]);

const CA_IANA_TIMEZONES = new Set([
	'America/Atikokan',
	'America/Blanc-Sablon',
	'America/Cambridge_Bay',
	'America/Coral_Harbour',
	'America/Creston',
	'America/Dawson',
	'America/Dawson_Creek',
	'America/Edmonton',
	'America/Fort_Nelson',
	'America/Glace_Bay',
	'America/Goose_Bay',
	'America/Halifax',
	'America/Inuvik',
	'America/Iqaluit',
	'America/Moncton',
	'America/Montreal',
	'America/Nipigon',
	'America/Pangnirtung',
	'America/Rainy_River',
	'America/Rankin_Inlet',
	'America/Regina',
	'America/Resolute',
	'America/St_Johns',
	'America/Swift_Current',
	'America/Thunder_Bay',
	'America/Toronto',
	'America/Vancouver',
	'America/Whitehorse',
	'America/Winnipeg',
	'America/Yellowknife'
]);

const MX_IANA_TIMEZONES = new Set([
	'America/Bahia_Banderas',
	'America/Cancun',
	'America/Chihuahua',
	'America/Ciudad_Juarez',
	'America/Ensenada',
	'America/Hermosillo',
	'America/Matamoros',
	'America/Mazatlan',
	'America/Merida',
	'America/Mexico_City',
	'America/Monterrey',
	'America/Ojinaga',
	'America/Santa_Isabel',
	'America/Tijuana'
]);

const TIMEZONE_TO_COUNTRY = new Map([
	['Asia/Jakarta', 'ID'],
	['Asia/Jayapura', 'ID'],
	['Asia/Makassar', 'ID'],
	['Asia/Pontianak', 'ID'],
	['Asia/Ujung_Pandang', 'ID'],
	['Asia/Calcutta', 'IN'],
	['Asia/Kolkata', 'IN'],
	['Asia/Tokyo', 'JP'],
	['Asia/Singapore', 'SG'],
	['Asia/Manila', 'PH'],
	['Asia/Bangkok', 'TH'],
	['Asia/Seoul', 'KR'],
	['Asia/Hong_Kong', 'HK'],
	['Asia/Taipei', 'TW'],
	['Asia/Shanghai', 'CN'],
	['Asia/Chongqing', 'CN'],
	['Asia/Dubai', 'AE'],
	['Asia/Jerusalem', 'IL'],
	['Asia/Tel_Aviv', 'IL'],
	['Asia/Kuala_Lumpur', 'MY'],
	['Asia/Kuching', 'MY'],
	['Asia/Ho_Chi_Minh', 'VN'],
	['Asia/Saigon', 'VN'],
	['Europe/London', 'GB'],
	['Europe/Belfast', 'GB'],
	['Europe/Dublin', 'IE'],
	['Europe/Paris', 'FR'],
	['Europe/Berlin', 'DE'],
	['Europe/Busingen', 'DE'],
	['Europe/Madrid', 'ES'],
	['Atlantic/Canary', 'ES'],
	['Europe/Rome', 'IT'],
	['Europe/Lisbon', 'PT'],
	['Atlantic/Madeira', 'PT'],
	['Europe/Amsterdam', 'NL'],
	['Europe/Brussels', 'BE'],
	['Europe/Zurich', 'CH'],
	['Europe/Vienna', 'AT'],
	['Europe/Warsaw', 'PL'],
	['Europe/Prague', 'CZ'],
	['Europe/Stockholm', 'SE'],
	['Europe/Oslo', 'NO'],
	['Europe/Copenhagen', 'DK'],
	['Europe/Helsinki', 'FI'],
	['Europe/Athens', 'GR'],
	['Europe/Budapest', 'HU'],
	['Europe/Bucharest', 'RO'],
	['Europe/Istanbul', 'TR'],
	['Pacific/Auckland', 'NZ'],
	['Pacific/Chatham', 'NZ'],
	['Africa/Johannesburg', 'ZA'],
	['America/Bogota', 'CO'],
	['America/Sao_Paulo', 'BR'],
	['America/Fortaleza', 'BR'],
	['America/Recife', 'BR'],
	['America/Bahia', 'BR'],
	['America/Belem', 'BR'],
	['America/Manaus', 'BR'],
	['America/Cuiaba', 'BR'],
	['America/Campo_Grande', 'BR'],
	['America/Porto_Velho', 'BR'],
	['America/Buenos_Aires', 'AR'],
	['America/Santiago', 'CL'],
	['America/Lima', 'PE'],
	['America/Costa_Rica', 'CR'],
	['America/Panama', 'PA']
]);

const LEGACY_TITLE_PREFIX_RE =
	/^[A-Z]{2,6}\s*(?:-\s*)?\((?=[^)]*(?:weekly|monthly|daily|bi[- ]?monthly|bimonthly|every other))[^)]*\)\s*:?\s*/i;
const TITLE_FORMATTING_PREFIX_RE = /^(?:[A-Z]{2,6}\s*:\s*\((?:[^)]*)\)\s*|[A-Z]{2,6}\s*-\s*)/i;

const PLACEHOLDER_LOCATION_NAMES = new Set([
	'meetup event',
	'meetup group',
	'weeklyrides listing',
	'reference link',
	'event link',
	'event website',
	'website',
	'register',
	'register here',
	'more info',
	'more information',
	'learn more',
	'click here',
	'details',
	'rsvp'
]);

const STREET_NUMBER_PREFIX_RE = /^\d+[a-z]?(?:-\d+[a-z]?)?\s+[A-Za-z0-9]/i;

const COMMERCIAL_TOUR_COPY_RE =
	/\b(?:double\s+occupancy|single\s+supplement|luggage\s+transfers?|van[- ]supported\s+tours?|support\s+van\s+and\s+hotels?|boutique\s+hotels?|hotel\s+accommodations?|guided\s+(?:bike|bicycle|cycling)\s+tours?|self[- ]guided\s+(?:bike|bicycle|cycling)\s+tours?|(?:bike|bicycle|cycling)\s+(?:vacations?|holidays?|tour\s+packages?|tour\s+company|tour\s+operator)|all[- ]inclusive\s+(?:bike|bicycle|cycling)|per\s+person\s+(?:based\s+on|sharing))\b/i;

const MULTI_DAY_TOUR_SPAN_RE =
	/\b(?:[2-9]|\d{2,})\s*[-–]?\s*(?:day|night)s?\b[\s\S]{0,60}\b(?:bike|bicycle|cycling|biking)?\s*(?:tours?|trips?|vacations?|holidays?|expeditions?)\b|\b(?:bike|bicycle|cycling|biking)\s+(?:tours?|trips?|vacations?|holidays?|expeditions?)\b[\s\S]{0,40}\b(?:[2-9]|\d{2,})\s*[-–]?\s*(?:day|night)s?\b/i;

const COMMERCIAL_TOUR_GROUP_RE =
	/Meetup group:\s*[^\n]*\b(?:bike\s+tours?|cycling\s+tours?|bicycle\s+tours?|active\s+vacations?|cycling\s+holidays?|cycling\s+vacations?|adventure\s+tours?)\b/i;

const WEEKLYRIDES_TOURING_CATEGORY_RE = /(?:^|\n)\s*Category:\s*Touring\s*(?:$|\n)/i;

const MULTI_DAY_TOUR_THRESHOLD_MS = 36 * 60 * 60 * 1000;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function compactWhitespace(value) {
	return safeTrim(value).replace(/\s+/g, ' ').trim();
}

function toEpochMs(value) {
	if (!value) return null;
	const ms = Date.parse(String(value));
	return Number.isFinite(ms) ? ms : null;
}

export function compareIsoTimestamps(left, right) {
	const leftMs = toEpochMs(left);
	const rightMs = toEpochMs(right);
	if (leftMs !== null && rightMs !== null && leftMs !== rightMs) {
		return leftMs - rightMs;
	}
	if (leftMs !== null && rightMs === null) return -1;
	if (leftMs === null && rightMs !== null) return 1;
	return safeTrim(left).localeCompare(safeTrim(right));
}

/**
 * @param {any} occurrences
 * @param {string | null} [nowIso]
 */
export function resolveEarliestFutureOccurrence(occurrences, nowIso = null) {
	const list = Array.isArray(occurrences)
		? occurrences
		: occurrences && typeof occurrences === 'object'
			? [occurrences]
			: [];
	const nowMs = nowIso ? toEpochMs(nowIso) : null;
	let earliest = null;
	/** @type {number | null} */
	let earliestMs = null;

	for (const occurrence of list) {
		if (!occurrence?.starts_at) continue;
		if (occurrence.status && occurrence.status !== 'scheduled') continue;
		const startMs = toEpochMs(occurrence.starts_at);
		if (startMs === null) continue;
		if (nowMs !== null && startMs < nowMs) continue;
		if (
			earliest === null ||
			earliestMs === null ||
			startMs < earliestMs ||
			(startMs === earliestMs &&
				safeTrim(occurrence.starts_at).localeCompare(safeTrim(earliest.starts_at)) < 0)
		) {
			earliest = occurrence;
			earliestMs = startMs;
		}
	}

	return earliest;
}

function stripPostalSuffix(value) {
	return compactWhitespace(value)
		.replace(/\s+\d{5}(?:-\d{4})?$/, '')
		.replace(/\s+[A-Za-z]\d[A-Za-z]\s*\d[A-Za-z]\d$/, '')
		.trim();
}

function normalizeComparableRideTitle(value) {
	const cleaned = compactWhitespace(value)
		.replace(LEGACY_TITLE_PREFIX_RE, '')
		.replace(TITLE_FORMATTING_PREFIX_RE, '')
		.replace(/\s{2,}/g, ' ')
		.replace(/[:-]+$/g, '')
		.trim();
	return cleaned.toLowerCase();
}

export function isUsRideTimezone(timezone) {
	const tz = safeTrim(timezone);
	if (!tz) return false;
	return US_IANA_TIMEZONES.has(tz);
}

export function inferCountryFromTimezone(timezone) {
	const tz = safeTrim(timezone);
	if (!tz || tz === 'UTC' || tz === 'Etc/UTC' || tz === 'GMT' || tz === 'Etc/GMT') {
		return '';
	}
	if (US_IANA_TIMEZONES.has(tz)) return 'US';
	if (CA_IANA_TIMEZONES.has(tz) || tz.startsWith('Canada/')) return 'CA';
	if (MX_IANA_TIMEZONES.has(tz) || tz.startsWith('Mexico/')) return 'MX';
	if (TIMEZONE_TO_COUNTRY.has(tz)) return TIMEZONE_TO_COUNTRY.get(tz) || '';
	if (tz.startsWith('Australia/')) return 'AU';
	if (tz.startsWith('America/Argentina/')) return 'AR';
	if (
		tz.startsWith('Europe/') ||
		tz.startsWith('Asia/') ||
		tz.startsWith('Africa/') ||
		tz.startsWith('Indian/')
	) {
		return 'ZZ';
	}
	if (tz.startsWith('America/') || tz.startsWith('Pacific/')) {
		return 'ZZ';
	}
	return '';
}

export function hasCoordinateAxis(value) {
	if (value === null || value === undefined || typeof value === 'boolean') return false;
	if (typeof value === 'string') return value.trim() !== '';
	return true;
}

export function sanitizeCoordinatePair(rawLatitude, rawLongitude) {
	if (
		rawLatitude === null ||
		rawLatitude === undefined ||
		typeof rawLatitude === 'boolean' ||
		rawLongitude === null ||
		rawLongitude === undefined ||
		typeof rawLongitude === 'boolean'
	) {
		return { latitude: null, longitude: null };
	}
	const latStr = typeof rawLatitude === 'string' ? rawLatitude.trim() : rawLatitude;
	const lngStr = typeof rawLongitude === 'string' ? rawLongitude.trim() : rawLongitude;
	if (latStr === '' || lngStr === '') {
		return { latitude: null, longitude: null };
	}
	const latitude = Number(latStr);
	const longitude = Number(lngStr);
	if (
		!Number.isFinite(latitude) ||
		!Number.isFinite(longitude) ||
		(latitude === 0 && longitude === 0) ||
		latitude < -90 ||
		latitude > 90 ||
		longitude < -180 ||
		longitude > 180
	) {
		return { latitude: null, longitude: null };
	}
	return { latitude, longitude };
}

export function isCorruptedLocationName(rawLocationName, rawTitle = '') {
	const name = compactWhitespace(rawLocationName);
	if (!name) return true;
	const lower = name.toLowerCase();
	if (PLACEHOLDER_LOCATION_NAMES.has(lower)) return true;
	if (/^(?:https?:\/\/|www\.)\S+$/i.test(name)) return true;

	const title = compactWhitespace(rawTitle);
	if (title) {
		if (lower === title.toLowerCase()) return true;
		const normalizedName = normalizeComparableRideTitle(name);
		const normalizedTitle = normalizeComparableRideTitle(title);
		if (normalizedName && normalizedTitle && normalizedName === normalizedTitle) {
			return true;
		}
	}
	return false;
}

function isKnownRegionToken(value) {
	const cleaned = stripPostalSuffix(value);
	if (!cleaned) return false;
	const usCode = normalizeRegionCode('US', cleaned);
	if (US_STATES[usCode]) return true;
	const caCode = normalizeRegionCode('CA', cleaned);
	if (CA_PROVINCES[caCode]) return true;
	const auCode = normalizeRegionCode('AU', cleaned);
	if (AU_STATES[auCode]) return true;
	return /^[A-Z]{2,3}$/.test(cleaned);
}

function isTrailingCountrySegment(lastRaw, prevRaw) {
	const last = stripPostalSuffix(lastRaw);
	if (!last) return false;
	const upper = last.toUpperCase();

	if (upper === 'CA') {
		if (!prevRaw) return false;
		const caCode = normalizeRegionCode('CA', stripPostalSuffix(prevRaw));
		return Boolean(CA_PROVINCES[caCode]);
	}

	if (
		['UNITED STATES', 'UNITED STATES OF AMERICA', 'USA', 'U.S.A.', 'U.S.', 'US'].includes(upper)
	) {
		return true;
	}

	const normalizedCountry = normalizeCountryCode(last);
	if (!normalizedCountry) return false;
	if (last.length > 2) return true;

	// Two-letter tail: if it does not collide with a US state code (e.g. GB, ES, FR, AU, NZ, MX), it is a country.
	const usCode = normalizeRegionCode('US', last);
	if (!US_STATES[usCode]) return true;

	return false;
}

/**
 * @param {any} rawAddress
 * @param {any} [fallbackGroup]
 */
export function deriveVenueNameFromAddress(rawAddress, fallbackGroup = null) {
	const address = compactWhitespace(rawAddress);
	if (address) {
		const rawSegments = address
			.split(',')
			.map((segment) => compactWhitespace(segment))
			.filter(Boolean);

		// Drop standalone numeric postal-code segments (e.g. Nominatim "... , Arizona, 85281, United States")
		const segments = rawSegments.filter(
			(part, idx) => idx === 0 || !/^\d{4,6}(?:-\d{4})?$/.test(part)
		);

		if (segments.length === 1) {
			return stripPostalSuffix(segments[0]) || segments[0];
		}

		const working = segments.slice();
		const last = working[working.length - 1];
		const prev = working.length >= 2 ? working[working.length - 2] : '';
		if (working.length >= 2 && isTrailingCountrySegment(last, prev)) {
			working.pop();
		}

		// Re-filter trailing standalone postal code if it preceded the country segment
		while (working.length >= 2 && /^\d{4,6}(?:-\d{4})?$/.test(working[working.length - 1])) {
			working.pop();
		}

		if (working.length === 1) {
			return stripPostalSuffix(working[0]) || working[0];
		}

		if (working.length === 2) {
			const first = working[0];
			const second = stripPostalSuffix(working[1]) || working[1];
			if (isKnownRegionToken(second) || STREET_NUMBER_PREFIX_RE.test(first)) {
				return [first, second].filter(Boolean).join(', ');
			}
			return first;
		}

		if (working.length >= 3) {
			const lead = working[0];
			if (!STREET_NUMBER_PREFIX_RE.test(lead) && !isCorruptedLocationName(lead)) {
				return lead;
			}
			const stateSeg = stripPostalSuffix(working[working.length - 1]);
			let cityIdx = working.length - 2;
			while (cityIdx > 0 && /\bcounty$/i.test(working[cityIdx])) {
				cityIdx -= 1;
			}
			const citySeg = stripPostalSuffix(working[cityIdx]);
			if (citySeg && stateSeg && !STREET_NUMBER_PREFIX_RE.test(citySeg)) {
				return `${citySeg}, ${stateSeg}`;
			}
			return lead;
		}
	}

	const groupCity = compactWhitespace(fallbackGroup?.city ?? fallbackGroup?.group_city);
	const groupRegion = compactWhitespace(
		fallbackGroup?.state_region ?? fallbackGroup?.group_state_region
	);
	if (groupCity || groupRegion) {
		return [groupCity, groupRegion].filter(Boolean).join(', ');
	}

	return '';
}

/**
 * @param {{ startLocationName?: any, startLocationAddress?: any, title?: any, group?: any }} [options]
 */
export function sanitizeRideLocationName({
	startLocationName,
	startLocationAddress,
	title,
	group = null
} = {}) {
	const rawName = compactWhitespace(startLocationName);
	if (!isCorruptedLocationName(rawName, title)) {
		return rawName;
	}
	return deriveVenueNameFromAddress(startLocationAddress, group);
}

/**
 * @param {{ existingIsNoDrop?: any, title?: any, summary?: any, description?: any, paceNotes?: any, accessibilityNotes?: any }} [options]
 */
export function inferNoDropFlag({
	existingIsNoDrop = false,
	title = '',
	summary = '',
	description = '',
	paceNotes = '',
	accessibilityNotes = ''
} = {}) {
	if (existingIsNoDrop === true) return true;
	const combined = [title, summary, description, paceNotes, accessibilityNotes]
		.map((part) => safeTrim(part))
		.filter(Boolean)
		.join('\n');
	if (!combined) return false;
	return NO_DROP_TEXT_RE.test(combined);
}

function parseTimestampMs(value) {
	if (!value) return null;
	if (value instanceof Date) {
		const ms = value.getTime();
		return Number.isFinite(ms) ? ms : null;
	}
	const raw = safeTrim(value);
	if (!raw) return null;
	const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
	if (dateOnlyMatch) {
		return Date.UTC(
			Number(dateOnlyMatch[1]),
			Number(dateOnlyMatch[2]) - 1,
			Number(dateOnlyMatch[3])
		);
	}
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : null;
}

const SYNTHETIC_MEETUP_SUMMARY_RE = /^community\s+ride\s+hosted\s+by\s+[^\n.!?]+\.?$/gim;

const MULTI_SPORT_CYCLING_RE =
	/\b(?:triathlon|triathletes?|tri\s+(?:club|training|workout)|duathlon|aquabike|brick\s+(?:workout|session|training|run|ride)|swim\s*[/,+&-]\s*bike|bike\s*[/,+&-]\s*run|run\s*[/,+&-]\s*bike|(?:bike|cycling)\s+(?:leg|segment|portion|stage|course)|pedal\s*(?:&|and|\+)\s*paddle|(?:bike|ride)\s*(?:&|and|\+)\s*(?:kayak|paddle|hike|run|swim)|(?:kayak|paddle|hike|run|swim)\s*(?:&|and|\+)\s*(?:bike|ride))\b/i;

const POST_WORK_RIDE_RE =
	/\b(?:post[- ]?(?:work|dig|maintenance|cleanup)\s+(?:group\s+|trail\s+|mtb\s+)?ride|followed\s+by\s+(?:a\s+|an\s+|our\s+)?(?:optional\s+|casual\s+|social\s+|group\s+|trail\s+|mtb\s+|gravel\s+|road\s+)?ride|ride\s+after(?:ward|wards)?|trail\s+work(?:day)?\s*(?:&|and|\+)\s*(?:group\s+|trail\s+|mtb\s+)?ride)\b/i;

const TRAIL_WORKDAY_NON_RIDE_RE =
	/\b(?:trail\s+work\s*day|trail\s+work\b|trail\s+maintenance|trail\s+build(?:ing)?\s+(?:day|session|work|volunteer)|volunteer\s+trail\s+(?:day|work|maintenance|build)|trail\s+crew\s+work|(?:park|beach|river|coastal)\s+clean[- ]?up)\b/i;

const NON_CYCLING_SPORT_RE =
	/\b(?:beach\s+volleyball|volleyball|pickleball|tennis|badminton|basketball|soccer|softball|baseball|kickball|ultimate\s+frisbee|disc\s+golf|golf(?:ing|\s+tournament|\s+outing)|bowling|dodgeball|cornhole|kayak(?:ing|s|ers)?|canoe(?:ing|s)?|paddle\s*board(?:ing|s)?|stand[- ]up\s+paddle(?:\s*board(?:ing)?)?|sup\s+(?:tour|touring|paddle|paddling|lesson|session|outing|yoga)|whitewater\s+rafting|rafting|surfing|snorkeling|scuba(?:\s+diving)?|sailing|dragon\s+boat(?:ing)?|rowing\s+(?:club|program|clinic|session)|hik(?:e|es|ing|ers)|backpack(?:ing|ers)|snowshoe(?:ing)?|trail\s+run(?:ning|s|ners)?|fun\s+run|(?:5k|10k)\s+run|half[- ]marathon|marathon\s+(?:training|run)|jogging|run(?:ning)?\s+club|walking\s+(?:club|group|tour)|dog\s+walk(?:ing)?|nature\s+walk|ruck(?:ing|\s+march)|rock\s+climbing|bouldering|mountaineering|(?:downhill|alpine|cross[- ]country)\s+ski(?:ing)?|snowboard(?:ing)?|ice\s+skating|roller\s+skating|inline\s+skating)\b/i;

const EXPLICIT_CYCLING_SIGNAL_RE =
	/\b(?:bicyc(?:le|les|ling|list|lists)|e-?bikes?|bikes?|biking|cycling|cyclists?|mtb|mountain\s+bik(?:e|es|ing)|gravel\s+(?:bike|bikes|biking|ride|rides|riding|grinder)|road\s+(?:bike|bikes|biking|cycling|ride|rides)|bmx|cyclocross|bikepacking|peloton|paceline|criterium|single[- ]?track|wheels\s+down|no[- ]drop|\d{1,2}\s*(?:-|to)\s*\d{1,2}\s*mph)\b/i;

function stripSyntheticSummary(value) {
	const raw = safeTrim(value);
	if (!raw) return '';
	return raw.replace(SYNTHETIC_MEETUP_SUMMARY_RE, '').trim();
}

export function isNonCyclingRideEvent(ride) {
	if (!ride || typeof ride !== 'object') return false;

	const title = safeTrim(ride.title);
	const summary = stripSyntheticSummary(ride.summary);
	const description = safeTrim(ride.description);
	const rideDetails = Array.isArray(ride.ride_details)
		? ride.ride_details[0]
		: (ride.rideDetails ?? ride.ride_details ?? null);
	const paceNotes = safeTrim(ride.paceNotes ?? ride.pace_notes ?? rideDetails?.pace_notes);

	const combinedText = [title, summary, description, paceNotes].filter(Boolean).join('\n');
	if (!combinedText) return false;

	if (MULTI_SPORT_CYCLING_RE.test(combinedText)) {
		return false;
	}

	if (TRAIL_WORKDAY_NON_RIDE_RE.test(combinedText)) {
		return !POST_WORK_RIDE_RE.test(combinedText);
	}

	if (!NON_CYCLING_SPORT_RE.test(combinedText)) {
		return false;
	}

	if (NON_CYCLING_SPORT_RE.test(title)) {
		return !EXPLICIT_CYCLING_SIGNAL_RE.test(title);
	}

	return !EXPLICIT_CYCLING_SIGNAL_RE.test(combinedText);
}

export function isCommercialRideTour(ride) {
	if (!ride || typeof ride !== 'object') return false;

	const startMs = parseTimestampMs(
		ride.nextOccurrenceStart ?? ride.next_occurrence_start ?? ride.starts_at ?? ride.startDate
	);
	const endMs = parseTimestampMs(
		ride.nextOccurrenceEnd ?? ride.next_occurrence_end ?? ride.ends_at ?? ride.endDate
	);
	if (startMs !== null && endMs !== null && endMs - startMs >= MULTI_DAY_TOUR_THRESHOLD_MS) {
		return true;
	}

	const category = safeTrim(ride.category).toLowerCase();
	if (category === 'touring') return true;

	const rideDetails = Array.isArray(ride.ride_details)
		? ride.ride_details[0]
		: (ride.rideDetails ?? ride.ride_details ?? null);

	const combinedText = [
		ride.title,
		ride.summary,
		ride.description,
		rideDetails?.pace_notes,
		ride.group?.name ?? ride.group_name
	]
		.map((part) => safeTrim(part))
		.filter(Boolean)
		.join('\n');

	if (!combinedText) return false;

	if (WEEKLYRIDES_TOURING_CATEGORY_RE.test(combinedText)) return true;
	if (COMMERCIAL_TOUR_COPY_RE.test(combinedText)) return true;
	if (COMMERCIAL_TOUR_GROUP_RE.test(combinedText)) return true;
	if (MULTI_DAY_TOUR_SPAN_RE.test(combinedText)) return true;
	if (
		/[([]\s*(?:[3-9]|\d{2,})\s*(?:[-–]\s*\d+\s*)?(?:day|night)s?\s*[\])]/i.test(
			safeTrim(ride.title)
		)
	) {
		return true;
	}

	return false;
}

const NON_CYCLING_WORKOUT_TITLE_RE =
	/\b(?:(?:triathlon|duathlon|aquathlon)\s+(?:workout|workouts|practice|session|sessions|training|clinic|swim|run|brick)|(?:beginner|morning|evening|weekly|open[- ]water|pool|track)\s+triathlon(?:\s+workout|\s+practice|\s+session)?|open[- ]water\s+swim|lap\s+swim|masters\s+swim|swim\s+workout|track\s+workout|running\s+workout|brick\s+workout|spin\s+class|indoor\s+spin)\b/i;

const EXPLICIT_OUTDOOR_BIKE_RIDE_RE =
	/\b(?:group\s+ride|bike\s+ride|bicycle\s+ride|cycling\s+ride|road\s+ride|gravel\s+ride|mountain\s+bike\s+ride|mtb\s+ride|social\s+ride|coffee\s+ride|no[- ]drop\s+ride)\b/i;

export function isNonCyclingWorkout(ride) {
	if (!ride || typeof ride !== 'object') return false;
	const title = safeTrim(ride.title);
	const summary = safeTrim(ride.summary);
	const description = safeTrim(ride.description);
	const primaryText = [title, summary].filter(Boolean).join('\n');
	if (!primaryText) return false;

	if (NON_CYCLING_WORKOUT_TITLE_RE.test(title)) {
		return !EXPLICIT_OUTDOOR_BIKE_RIDE_RE.test(title);
	}
	if (
		/\b(?:triathlon|duathlon|aquathlon)\b/i.test(title) &&
		/\b(?:workout|swim|run|brick|track)\b/i.test(primaryText) &&
		!EXPLICIT_OUTDOOR_BIKE_RIDE_RE.test(primaryText)
	) {
		return true;
	}
	if (
		NON_CYCLING_WORKOUT_TITLE_RE.test(summary) &&
		!EXPLICIT_OUTDOOR_BIKE_RIDE_RE.test(`${title}\n${summary}\n${description}`)
	) {
		return true;
	}
	return false;
}

/**
 * Build a normalized deduplication key for collapsing duplicate single-occurrence
 * series rows (e.g. weekly Meetup clones) onto a single recurring ride entry.
 *
 * @param {any} ride
 * @param {{ hostGroup?: any; location?: string | null }} [options]
 * @returns {string}
 */
export function buildRideSeriesKey(ride, { hostGroup = null, location = null } = {}) {
	if (!ride || typeof ride !== 'object') return '';
	const normTitle = safeTrim(ride.title).toLowerCase().replace(/\s+/g, ' ').trim();
	if (!normTitle) return '';

	const rawDetails = Array.isArray(ride.ride_details)
		? (ride.ride_details[0] ?? null)
		: (ride.rideDetails ?? ride.ride_details ?? ride.ride_details_json ?? null);
	const rawGroup =
		hostGroup ??
		(Array.isArray(ride.group) ? (ride.group[0] ?? null) : (ride.group ?? ride.group_json ?? null));

	const organizerKey = safeTrim(
		rawGroup?.id ??
			ride.host_group_id ??
			ride.hostGroupId ??
			ride.group_id ??
			ride.externalOrganizerName ??
			ride.external_organizer_name ??
			rawDetails?.external_organizer_name ??
			rawGroup?.name ??
			ride.group_name ??
			''
	)
		.toLowerCase()
		.replace(/\s+/g, ' ');

	const locKey = safeTrim(
		location ??
			ride.startLocationAddress ??
			ride.start_location_address ??
			ride.location ??
			ride.startLocationName ??
			ride.start_location_name ??
			''
	)
		.toLowerCase()
		.replace(/\s+/g, ' ');

	return `${normTitle}::${organizerKey}::${locKey}`;
}

/**
 * @param {Record<string, any>} [input]
 */
export function projectRideReadFields(input = {}) {
	const rawRideDetails = Array.isArray(input.ride_details)
		? (input.ride_details[0] ?? null)
		: (input.rideDetails ?? input.ride_details ?? null);

	const rawGroup = Array.isArray(input.group) ? (input.group[0] ?? null) : (input.group ?? null);
	const groupFallback = rawGroup || {
		city: input.group_city,
		state_region: input.group_state_region
	};

	const title = input.title ?? '';
	const summary = input.summary ?? '';
	const description = input.description ?? '';
	const startLocationAddress = input.startLocationAddress ?? input.start_location_address ?? null;
	const rawStartLocationName = input.startLocationName ?? input.start_location_name ?? '';

	const startLocationName = sanitizeRideLocationName({
		startLocationName: rawStartLocationName,
		startLocationAddress,
		title,
		group: groupFallback
	});

	const hasCamelCoords =
		hasCoordinateAxis(input.startLatitude) || hasCoordinateAxis(input.startLongitude);
	const coords = hasCamelCoords
		? sanitizeCoordinatePair(input.startLatitude, input.startLongitude)
		: sanitizeCoordinatePair(input.start_latitude, input.start_longitude);

	const isNoDrop = inferNoDropFlag({
		existingIsNoDrop: Boolean(rawRideDetails?.is_no_drop ?? input.is_no_drop ?? input.isNoDrop),
		title,
		summary,
		description,
		paceNotes: rawRideDetails?.pace_notes ?? '',
		accessibilityNotes: rawRideDetails?.accessibility_notes ?? ''
	});

	const rawImageUrls = Array.isArray(rawRideDetails?.image_urls)
		? rawRideDetails.image_urls
		: Array.isArray(input.image_urls)
			? input.image_urls
			: Array.isArray(input.imageUrls)
				? input.imageUrls
				: [];
	const sanitizedImageUrls = sanitizeStorageMediaUrlList(rawImageUrls);
	const imageAltByUrl = normalizeRideImageAltByUrl(
		rawRideDetails?.image_alt_by_url ??
			rawRideDetails?.imageAltByUrl ??
			input.image_alt_by_url ??
			input.imageAltByUrl,
		sanitizedImageUrls
	);

	const rideDetails = rawRideDetails
		? {
				...rawRideDetails,
				is_no_drop: isNoDrop,
				...(Array.isArray(rawRideDetails.image_urls) ? { image_urls: sanitizedImageUrls } : {}),
				image_alt_by_url: imageAltByUrl
			}
		: {
				is_no_drop: isNoDrop,
				image_urls: sanitizedImageUrls,
				image_alt_by_url: imageAltByUrl
			};

	return {
		startLocationName,
		start_location_name: startLocationName,
		startLatitude: coords.latitude,
		startLongitude: coords.longitude,
		start_latitude: coords.latitude,
		start_longitude: coords.longitude,
		isNoDrop,
		is_no_drop: isNoDrop,
		rideDetails
	};
}

/**
 * @param {any} options
 * @returns {{ activity: any, rideDetails: any, occurrences: any[] }}
 */
export function projectLoadedRideRecord({
	activity,
	rideDetails = null,
	occurrenceRows = [],
	rsvpsByOccurrenceId = new Map(),
	formatOccurrenceTitle = (act, occ) => safeTrim(occ?.title_override || act?.title),
	includeTemplates = false
}) {
	const shouldProjectReadFields = !includeTemplates;
	const projected = shouldProjectReadFields
		? projectRideReadFields({
				...activity,
				rideDetails
			})
		: null;

	const resolvedActivity = projected
		? {
				...activity,
				start_location_name: projected.start_location_name,
				start_latitude: projected.start_latitude,
				start_longitude: projected.start_longitude
			}
		: activity;

	const resolvedRideDetails = projected ? projected.rideDetails : (rideDetails ?? null);

	const resolvedOccurrences = (Array.isArray(occurrenceRows) ? occurrenceRows : []).map(
		(occurrence) => {
			if (!shouldProjectReadFields) {
				return {
					...occurrence,
					title: formatOccurrenceTitle(resolvedActivity, occurrence),
					rsvps: rsvpsByOccurrenceId.get(String(occurrence.id)) ?? []
				};
			}
			const hasOwnLocationName = safeTrim(occurrence.start_location_name) !== '';
			const occLocationName = hasOwnLocationName
				? sanitizeRideLocationName({
						startLocationName: occurrence.start_location_name,
						startLocationAddress:
							occurrence.start_location_address || resolvedActivity.start_location_address,
						title: formatOccurrenceTitle(resolvedActivity, occurrence),
						group: resolvedActivity.group
					})
				: occurrence.start_location_name;
			const hasSnakeCoords =
				hasCoordinateAxis(occurrence.start_latitude) ||
				hasCoordinateAxis(occurrence.start_longitude);
			const occCoords = hasSnakeCoords
				? sanitizeCoordinatePair(occurrence.start_latitude, occurrence.start_longitude)
				: sanitizeCoordinatePair(occurrence.startLatitude, occurrence.startLongitude);
			const hasCamelCoords =
				occurrence.startLatitude !== undefined || occurrence.startLongitude !== undefined;

			return {
				...occurrence,
				start_location_name: occLocationName,
				start_latitude: occCoords.latitude,
				start_longitude: occCoords.longitude,
				...(hasCamelCoords
					? {
							startLatitude: occCoords.latitude,
							startLongitude: occCoords.longitude
						}
					: {}),
				title: formatOccurrenceTitle(resolvedActivity, occurrence),
				rsvps: rsvpsByOccurrenceId.get(String(occurrence.id)) ?? []
			};
		}
	);

	return {
		activity: resolvedActivity,
		rideDetails: resolvedRideDetails,
		occurrences: resolvedOccurrences
	};
}
