import { stripMarkdown } from '#lib/learn/readingAid.js';
import { isSafeInternalPath } from '#lib/security/navigation.js';
import { canAccessLearnAiArticle } from '#lib/server/learnAiCore.js';
import {
	isProtectedLearnCatalogSlug,
	resolveStaticLearnCatalogEntryBySlugOrId,
	SAFE_PASSING_LAWS_SLUG
} from '#lib/server/learnCatalog.js';
import { isPlaceholderLearnArticle } from '#lib/server/learnRecommendations.js';
import {
	compareIsoTimestamps,
	resolveEarliestFutureOccurrence
} from '#lib/server/rideDirectory.js';
import { classifyExternalRideUrl } from '#lib/rides/externalLinks.js';
import { resolveExternalRideMetadata } from '#lib/server/ridePayload.js';
import { sanitizeRideLocationName } from '#lib/server/rideReadProjection.js';
import { isDigitalRoadIdCode, ROAD_ID_CODE_PATTERN } from '#lib/server/roadId.js';

export const MAX_CURRENT_PAGE_CONTEXT_CHARS = 2400;

const RESERVED_GROUP_SLUGS = new Set(['new']);
const RESERVED_RIDE_SLUGS = new Set(['new', 'widget']);
const RESERVED_VOLUNTEER_SLUGS = new Set(['new', 'groups']);
const RESERVED_ROAD_ID_SEGMENTS = new Set(['orders', 'claim', 'profile']);
const RESERVED_LEARN_SLUGS = new Set(['new', 'category', 'categories', 'search', 'to-do', 'todo']);

const ROAD_ID_CRASH_CHECKLIST_STEPS = [
	'1. Check for Injuries: Call 911 immediately if anyone is hurt, and stay still if a head, neck, or back injury is suspected.',
	'2. Get to Safety: Move yourself and bikes out of active traffic lanes to a sidewalk or shoulder when safe to do so.',
	"3. Exchange Information: Record the driver's name, phone, address, driver's license number, license plate, insurance details, and vehicle make/model.",
	'4. Document Everything: Photograph the scene, vehicle, bike and gear damage, visible injuries, road conditions, and gather witness names and phone numbers.',
	'5. Follow Up: Seek a medical evaluation even if symptoms feel minor, file an official police report, and connect with local bike advocacy or legal resources.'
];

const ROAD_ID_ALERT_SUMMARY =
	'A.L.E.R.T. Rider Habits — Aware (scan intersections and parked cars for dooring), Lawful (ride predictably with traffic and signals), Eye Contact (confirm drivers see you before crossing), Visible (run daytime/night lights and high-contrast gear), Tools (wear a properly fitted helmet and carry an In Case Road ID wristband).';

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function clipClean(text, maxChars) {
	const normalized = safeTrim(text).replace(/\s+/g, ' ');
	if (!normalized || normalized.length <= maxChars) return normalized;
	if (maxChars <= 1) return normalized.slice(0, Math.max(0, maxChars));
	const sliced = normalized.slice(0, maxChars - 1);
	const lastSpace = sliced.lastIndexOf(' ');
	const base = lastSpace >= Math.floor(maxChars * 0.6) ? sliced.slice(0, lastSpace) : sliced;
	return `${base.replace(/[.,;:\s]+$/, '')}…`;
}

/**
 * Cap serialized current_page_context strictly at <= maxChars characters.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function capCurrentPageContextText(text, maxChars = MAX_CURRENT_PAGE_CONTEXT_CHARS) {
	const trimmed = safeTrim(text);
	if (!trimmed) return '';
	if (trimmed.length <= maxChars) return trimmed;
	if (maxChars <= 1) return trimmed.slice(0, Math.max(0, maxChars));
	const slice = trimmed.slice(0, maxChars - 1);
	const newlineIdx = slice.lastIndexOf('\n');
	if (newlineIdx >= Math.floor(maxChars * 0.65)) {
		return `${slice.slice(0, newlineIdx).trimEnd()}\n…`;
	}
	const spaceIdx = slice.lastIndexOf(' ');
	if (spaceIdx >= Math.floor(maxChars * 0.65)) {
		return `${slice.slice(0, spaceIdx).trimEnd()}…`;
	}
	return `${slice}…`;
}

/**
 * Validate `pathname` with `isSafeInternalPath` and return a normalized internal
 * pathname (without query/hash or dot traversal segments), or `''` when invalid.
 *
 * @param {unknown} rawPathname
 * @returns {string}
 */
export function normalizeSafeAssistantPathname(rawPathname) {
	if (typeof rawPathname !== 'string') return '';
	const trimmed = rawPathname.trim();
	if (!trimmed || trimmed.length > 512) return '';
	if (!isSafeInternalPath(trimmed)) return '';

	const rawPathOnly = trimmed.split(/[?#]/, 1)[0] || '';
	if (rawPathOnly.split('/').some((seg) => seg === '.' || seg === '..')) {
		return '';
	}

	let decodedPathOnly = '';
	try {
		decodedPathOnly = decodeURIComponent(rawPathOnly);
	} catch {
		return '';
	}
	if (
		decodedPathOnly.includes('\\') ||
		decodedPathOnly.startsWith('//') ||
		decodedPathOnly.split('/').some((seg) => seg === '.' || seg === '..')
	) {
		return '';
	}

	try {
		const parsed = new URL(trimmed, 'https://internal.invalid');
		if (parsed.origin !== 'https://internal.invalid') return '';
		const collapsed = parsed.pathname.replace(/\/{2,}/g, '/');
		const normalized =
			collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
		if (!isSafeInternalPath(normalized)) return '';
		return normalized;
	} catch {
		return '';
	}
}

/**
 * Parse a safe normalized pathname into a supported detail route descriptor.
 *
 * @param {string} pathname
 * @returns {{ kind: 'group' | 'ride' | 'volunteer' | 'roadid' | 'learn', param: string, pathname: string } | null}
 */
export function matchAssistantDetailRoute(pathname) {
	const safePath = normalizeSafeAssistantPathname(pathname);
	if (!safePath || safePath === '/') return null;

	const segments = safePath
		.split('/')
		.filter(Boolean)
		.map((segment) => {
			try {
				return decodeURIComponent(segment).trim();
			} catch {
				return '';
			}
		});

	if (segments.length !== 2 || !segments[0] || !segments[1]) {
		return null;
	}

	const [prefix, rawParam] = segments;
	const lowerPrefix = prefix.toLowerCase();
	const lowerParam = rawParam.toLowerCase();

	if (lowerPrefix === 'groups') {
		if (RESERVED_GROUP_SLUGS.has(lowerParam)) return null;
		return {
			kind: 'group',
			param: lowerParam,
			pathname: `/groups/${encodeURIComponent(lowerParam)}`
		};
	}

	if (lowerPrefix === 'ride') {
		if (RESERVED_RIDE_SLUGS.has(lowerParam)) return null;
		return { kind: 'ride', param: rawParam, pathname: `/ride/${encodeURIComponent(rawParam)}` };
	}

	if (lowerPrefix === 'volunteer') {
		if (RESERVED_VOLUNTEER_SLUGS.has(lowerParam)) return null;
		return {
			kind: 'volunteer',
			param: rawParam,
			pathname: `/volunteer/${encodeURIComponent(rawParam)}`
		};
	}

	if (lowerPrefix === 'roadid') {
		if (RESERVED_ROAD_ID_SEGMENTS.has(lowerParam)) return null;
		if (!ROAD_ID_CODE_PATTERN.test(rawParam)) return null;
		return {
			kind: 'roadid',
			param: rawParam,
			pathname: `/roadid/${encodeURIComponent(rawParam)}`
		};
	}

	if (lowerPrefix === 'learn') {
		if (RESERVED_LEARN_SLUGS.has(lowerParam)) return null;
		return {
			kind: 'learn',
			param: lowerParam,
			pathname: `/learn/${encodeURIComponent(lowerParam)}`
		};
	}

	return null;
}

/**
 * Execute a Supabase single-row query defensively so unit-test mocks and partial builders never throw.
 *
 * @param {any} query
 * @returns {Promise<any>}
 */
async function safeMaybeSingle(query) {
	if (!query) return null;
	try {
		if (typeof query.maybeSingle === 'function') {
			const res = await query.maybeSingle();
			if (res?.error) return null;
			return res?.data ?? null;
		}
		if (typeof query.single === 'function') {
			const res = await query.single();
			if (res?.error) return null;
			return res?.data ?? null;
		}
		const res = await query;
		if (res?.error) return null;
		if (Array.isArray(res?.data)) return res.data[0] ?? null;
		return res?.data ?? null;
	} catch {
		return null;
	}
}

/**
 * Execute a Supabase list query defensively.
 *
 * @param {any} query
 * @returns {Promise<any[]>}
 */
async function safeList(query) {
	if (!query) return [];
	try {
		const res = await query;
		if (res?.error || !Array.isArray(res?.data)) return [];
		return res.data;
	} catch {
		return [];
	}
}

/**
 * @param {string | null | undefined} isoValue
 * @param {string | null | undefined} [timezone]
 * @returns {string}
 */
function formatDateLabel(isoValue, timezone = null) {
	const raw = safeTrim(isoValue);
	if (!raw) return '';
	const parsed = new Date(raw);
	if (Number.isNaN(parsed.getTime())) return raw;
	try {
		return new Intl.DateTimeFormat('en-US', {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
			...(timezone ? { timeZone: timezone } : { timeZone: 'UTC' }),
			timeZoneName: 'short'
		}).format(parsed);
	} catch {
		return parsed.toISOString();
	}
}

/**
 * Sanitize an optional occurrence identifier supplied by the ride detail page.
 *
 * @param {unknown} rawOccurrenceId
 * @returns {string}
 */
export function normalizeSelectedOccurrenceId(rawOccurrenceId) {
	if (typeof rawOccurrenceId !== 'string' && typeof rawOccurrenceId !== 'number') return '';
	const trimmed = String(rawOccurrenceId).trim();
	if (!trimmed || trimmed.length > 120) return '';
	return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : '';
}

/**
 * Find a specific upcoming scheduled occurrence matching `selectedOccurrenceId`.
 *
 * @param {any} occurrences
 * @param {string} selectedOccurrenceId
 * @param {string | null} [nowIso]
 */
function resolveMatchingFutureOccurrence(occurrences, selectedOccurrenceId, nowIso = null) {
	const targetId = normalizeSelectedOccurrenceId(selectedOccurrenceId);
	if (!targetId) return null;
	const list = Array.isArray(occurrences)
		? occurrences
		: occurrences && typeof occurrences === 'object'
			? [occurrences]
			: [];
	const nowMs = nowIso ? Date.parse(nowIso) : Number.NaN;
	const checkFuture = Number.isFinite(nowMs);
	for (const occurrence of list) {
		if (!occurrence?.starts_at) continue;
		if (String(occurrence.id ?? '').trim() !== targetId) continue;
		if (occurrence.status && occurrence.status !== 'scheduled') continue;
		const startMs = Date.parse(String(occurrence.starts_at));
		if (!Number.isFinite(startMs)) continue;
		if (checkFuture && startMs < nowMs) continue;
		return occurrence;
	}
	return null;
}

/**
 * Resolve an occurrence-level location override when present, falling back to the series location
 * only when neither occurrence name nor occurrence address was overridden.
 *
 * @param {unknown} occurrenceName
 * @param {unknown} occurrenceAddress
 * @param {unknown} fallbackName
 * @param {unknown} fallbackAddress
 * @returns {string}
 */
function resolveOccurrenceLocation(
	occurrenceName,
	occurrenceAddress,
	fallbackName,
	fallbackAddress
) {
	const occName = safeTrim(occurrenceName);
	const occAddress = safeTrim(occurrenceAddress);
	if (occName || occAddress) {
		return [occName, occAddress].filter(Boolean).join(', ');
	}
	return [safeTrim(fallbackName), safeTrim(fallbackAddress)].filter(Boolean).join(', ');
}

/**
 * @param {any} supabase
 * @param {string} slug
 * @param {Date} now
 */
async function resolveGroupPageContext(supabase, slug, now) {
	if (!supabase || typeof supabase.from !== 'function') return null;

	let q = supabase
		.from('groups')
		.select(
			'id,slug,name,tagline,description,city,state_region,country,service_area_description,activity_frequency,typical_activity_day_time,website_url,public_contact_email,public_phone_number,preferred_cta_kind,preferred_cta_label,preferred_cta_url,how_to_join_instructions,membership_info,is_published'
		);
	if (typeof q.eq === 'function') {
		q = q.eq('slug', slug).eq('is_published', true);
	}
	const group = await safeMaybeSingle(q);
	if (!group || group.is_published === false || !safeTrim(group.name)) return null;
	if (safeTrim(group.slug) && safeTrim(group.slug).toLowerCase() !== slug.toLowerCase()) {
		return null;
	}

	const nowIso = now.toISOString();
	let ridesQuery = supabase
		.from('activity_events')
		.select(
			'slug,title,next_occurrence_start,start_location_name,start_location_address,timezone,upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status,title_override,start_location_name,start_location_address)'
		);
	if (typeof ridesQuery?.eq === 'function') {
		ridesQuery = ridesQuery
			.eq('host_group_id', group.id)
			.eq('activity_type', 'ride')
			.eq('status', 'published')
			.eq('upcoming_occurrences.status', 'scheduled');
	}
	if (typeof ridesQuery?.gte === 'function') {
		ridesQuery = ridesQuery.gte('upcoming_occurrences.starts_at', nowIso);
	}
	if (typeof ridesQuery?.order === 'function') {
		ridesQuery = ridesQuery.order('starts_at', {
			referencedTable: 'upcoming_occurrences',
			ascending: true
		});
	}
	if (typeof ridesQuery?.limit === 'function') {
		ridesQuery = ridesQuery.limit(1, { referencedTable: 'upcoming_occurrences' }).limit(12);
	}

	let volunteerQuery = supabase
		.from('volunteer_events')
		.select('slug,title,event_start,location_name,timezone');
	if (typeof volunteerQuery?.eq === 'function') {
		volunteerQuery = volunteerQuery.eq('host_group_id', group.id).eq('status', 'published');
	}
	if (typeof volunteerQuery?.gte === 'function') {
		volunteerQuery = volunteerQuery.gte('event_start', nowIso);
	}
	if (typeof volunteerQuery?.order === 'function') {
		volunteerQuery = volunteerQuery.order('event_start', { ascending: true });
	}
	if (typeof volunteerQuery?.limit === 'function') {
		volunteerQuery = volunteerQuery.limit(3);
	}

	const [rawUpcomingRides, upcomingVolunteer] = await Promise.all([
		safeList(ridesQuery),
		safeList(volunteerQuery)
	]);
	const upcomingRides = rawUpcomingRides
		.map((ride) => {
			const embeddedOccurrences = ride?.upcoming_occurrences ?? ride?.activity_occurrences;
			const hasEmbeddedOccurrences = embeddedOccurrences !== undefined;
			const earliest = hasEmbeddedOccurrences
				? resolveEarliestFutureOccurrence(embeddedOccurrences, nowIso)
				: null;
			const resolvedStart = hasEmbeddedOccurrences
				? (earliest?.starts_at ?? null)
				: (ride?.next_occurrence_start ?? null);
			if (!resolvedStart) return null;
			const resolvedTitle = safeTrim(earliest?.title_override) || safeTrim(ride?.title);
			const resolvedStartLocation = earliest
				? safeTrim(earliest.start_location_name) ||
					safeTrim(earliest.start_location_address) ||
					safeTrim(ride?.start_location_name) ||
					safeTrim(ride?.start_location_address)
				: safeTrim(ride?.start_location_name) || safeTrim(ride?.start_location_address);
			return {
				...ride,
				title: resolvedTitle,
				start_location_name: resolvedStartLocation,
				next_occurrence_start: resolvedStart
			};
		})
		.filter((ride) => ride !== null)
		.sort((a, b) => compareIsoTimestamps(a.next_occurrence_start, b.next_occurrence_start))
		.slice(0, 3);

	const groupSlug = safeTrim(group.slug) || slug;
	const url = `/groups/${encodeURIComponent(groupSlug)}`;
	const locationParts = [safeTrim(group.city), safeTrim(group.state_region)].filter(Boolean);
	const locationText = locationParts.join(', ');
	const lines = [
		`Active page: Cycling Group Profile (${url})`,
		`Group name: ${safeTrim(group.name)}`
	];
	if (locationText) lines.push(`Location: ${locationText}`);
	if (safeTrim(group.service_area_description)) {
		lines.push(`Service area: ${clipClean(group.service_area_description, 200)}`);
	}
	if (safeTrim(group.tagline)) {
		lines.push(`Tagline: ${clipClean(group.tagline, 220)}`);
	}
	if (safeTrim(group.description)) {
		lines.push(`Overview: ${clipClean(stripMarkdown(group.description), 560)}`);
	}
	const scheduleBits = [
		safeTrim(group.activity_frequency),
		safeTrim(group.typical_activity_day_time)
	].filter(Boolean);
	if (scheduleBits.length) {
		lines.push(`Typical schedule: ${clipClean(scheduleBits.join(' · '), 200)}`);
	}
	if (safeTrim(group.how_to_join_instructions)) {
		lines.push(`How to join: ${clipClean(stripMarkdown(group.how_to_join_instructions), 260)}`);
	} else if (safeTrim(group.membership_info)) {
		lines.push(`Membership: ${clipClean(stripMarkdown(group.membership_info), 260)}`);
	}
	if (safeTrim(group.website_url)) {
		lines.push(`Website: ${clipClean(group.website_url, 160)}`);
	}
	if (upcomingRides.length > 0) {
		const rideItems = upcomingRides
			.slice(0, 3)
			.map((ride) => {
				const when = formatDateLabel(ride.next_occurrence_start, ride.timezone);
				const rSlug = safeTrim(ride.slug);
				const label = rSlug ? `${safeTrim(ride.title)} (/ride/${rSlug})` : safeTrim(ride.title);
				return [label, when, safeTrim(ride.start_location_name)].filter(Boolean).join(' — ');
			})
			.filter(Boolean);
		if (rideItems.length) {
			lines.push(`Upcoming hosted rides: ${clipClean(rideItems.join('; '), 360)}`);
		}
	}
	if (upcomingVolunteer.length > 0) {
		const volItems = upcomingVolunteer
			.slice(0, 3)
			.map((ev) => {
				const when = formatDateLabel(ev.event_start, ev.timezone);
				const vSlug = safeTrim(ev.slug);
				const label = vSlug ? `${safeTrim(ev.title)} (/volunteer/${vSlug})` : safeTrim(ev.title);
				return [label, when, safeTrim(ev.location_name)].filter(Boolean).join(' — ');
			})
			.filter(Boolean);
		if (volItems.length) {
			lines.push(`Upcoming volunteer shifts: ${clipClean(volItems.join('; '), 320)}`);
		}
	}

	const summaryPieces = [
		safeTrim(group.tagline) || clipClean(stripMarkdown(group.description || ''), 240),
		scheduleBits.length ? `Typical schedule: ${scheduleBits.join(' · ')}.` : '',
		safeTrim(group.how_to_join_instructions)
			? `How to join: ${clipClean(stripMarkdown(group.how_to_join_instructions), 160)}`
			: ''
	].filter(Boolean);

	return {
		kind: 'group',
		pathname: url,
		url,
		navLabel: `View ${clipClean(group.name, 36)}`,
		title: safeTrim(group.name),
		subtitle: locationText || null,
		summary: clipClean(summaryPieces.join(' '), 420) || `${safeTrim(group.name)} cycling group.`,
		upcomingRides: upcomingRides.slice(0, 3),
		upcomingVolunteer: upcomingVolunteer.slice(0, 3),
		text: capCurrentPageContextText(lines.join('\n'))
	};
}

/**
 * @param {unknown} externalEventUrl
 * @returns {string}
 */
function resolveExternalRegistrationLabel(externalEventUrl) {
	const raw = safeTrim(externalEventUrl);
	if (!raw) return '';
	try {
		const host = new URL(raw).hostname.replace(/^www\./i, '').toLowerCase();
		if (host === 'meetup.com' || host.endsWith('.meetup.com')) return 'Register on Meetup';
		if (host === 'bikereg.com' || host.endsWith('.bikereg.com')) return 'Register on BikeReg';
		if (host === 'eventbrite.com' || host.endsWith('.eventbrite.com')) {
			return 'Register on Eventbrite';
		}
	} catch {
		// Fall back to generic external registration label.
	}
	return 'View event & register';
}

function joinSanitizedLocation(venueName, addressText) {
	const cleanVenue = safeTrim(venueName);
	const cleanAddress = safeTrim(addressText);
	if (cleanVenue && cleanAddress) {
		if (cleanAddress.toLowerCase().startsWith(cleanVenue.toLowerCase())) {
			return cleanAddress;
		}
		return `${cleanVenue}, ${cleanAddress}`;
	}
	return cleanVenue || cleanAddress || '';
}

/**
 * @param {any} supabase
 * @param {string} slug
 * @param {Date} now
 * @param {string} [selectedOccurrenceId]
 */
async function resolveRidePageContext(supabase, slug, now, selectedOccurrenceId = '') {
	if (!supabase || typeof supabase.from !== 'function') return null;

	let q = supabase
		.from('activity_events')
		.select(
			'id,slug,title,summary,description,starts_at,ends_at,next_occurrence_start,next_occurrence_end,is_recurring,timezone,start_location_name,start_location_address,host_user_id,host_group_id,source_event_id,activity_type,status,upcoming_occurrences:activity_occurrences(id,starts_at,ends_at,status,title_override,start_location_name,start_location_address,end_location_name,end_location_address)'
		);
	if (typeof q.eq === 'function') {
		q = q.eq('slug', slug).eq('activity_type', 'ride').eq('status', 'published');
	}
	const ride = await safeMaybeSingle(q);
	if (
		!ride ||
		(ride.status && ride.status !== 'published') ||
		(ride.activity_type && ride.activity_type !== 'ride') ||
		!safeTrim(ride.title)
	) {
		return null;
	}

	let detailsQuery = supabase
		.from('ride_details')
		.select(
			'estimated_distance_miles,estimated_duration_minutes,elevation_gain_feet,pace_notes,is_no_drop,surface_types,bike_suitability,accessibility_notes,waiver_required,end_location_name,end_location_address,external_event_url,external_group_url,external_organizer_name'
		);
	if (typeof detailsQuery?.eq === 'function') {
		detailsQuery = detailsQuery.eq('activity_event_id', ride.id);
	}

	/** @type {Promise<any>} */
	let hostGroupPromise = Promise.resolve(null);
	if (ride.host_group_id) {
		let gq = supabase.from('groups').select('slug,name,city,state_region,is_published');
		if (typeof gq?.eq === 'function') {
			gq = gq.eq('id', ride.host_group_id).eq('is_published', true);
		}
		hostGroupPromise = safeMaybeSingle(gq);
	}

	const [details, hostGroup] = await Promise.all([safeMaybeSingle(detailsQuery), hostGroupPromise]);

	const rideSlug = safeTrim(ride.slug) || slug;
	const url = `/ride/${encodeURIComponent(rideSlug)}`;
	const nowIso = now.toISOString();
	const embeddedOccurrences = ride?.upcoming_occurrences ?? ride?.activity_occurrences;
	const hasEmbeddedOccurrences = embeddedOccurrences !== undefined;
	const selectedFuture = hasEmbeddedOccurrences
		? resolveMatchingFutureOccurrence(embeddedOccurrences, selectedOccurrenceId, nowIso)
		: null;
	const earliestFuture = hasEmbeddedOccurrences
		? resolveEarliestFutureOccurrence(embeddedOccurrences, nowIso)
		: null;
	const activeOccurrence = selectedFuture ?? earliestFuture;
	const isSelectedOccurrence = Boolean(selectedFuture);
	const activeStartIso = hasEmbeddedOccurrences
		? activeOccurrence?.starts_at ||
			(Array.isArray(embeddedOccurrences) && embeddedOccurrences.length === 0
				? ride.next_occurrence_start || ride.starts_at
				: '')
		: ride.next_occurrence_start || ride.starts_at;
	const startWhen = formatDateLabel(activeStartIso, ride.timezone);
	const occurrenceTitleOverride = safeTrim(activeOccurrence?.title_override);
	const effectiveTitle = occurrenceTitleOverride || safeTrim(ride.title);
	const hasOccurrenceStartOverride = Boolean(
		safeTrim(activeOccurrence?.start_location_name) ||
		safeTrim(activeOccurrence?.start_location_address)
	);
	const rawStartName = hasOccurrenceStartOverride
		? safeTrim(activeOccurrence?.start_location_name)
		: safeTrim(ride.start_location_name);
	const rawStartAddress = hasOccurrenceStartOverride
		? safeTrim(activeOccurrence?.start_location_address)
		: safeTrim(ride.start_location_address);
	const sanitizedStartName = sanitizeRideLocationName({
		startLocationName: rawStartName,
		startLocationAddress: rawStartAddress,
		title: effectiveTitle,
		group: hostGroup
	});
	const startWhere = joinSanitizedLocation(sanitizedStartName, rawStartAddress);
	const endWhere = resolveOccurrenceLocation(
		activeOccurrence?.end_location_name,
		activeOccurrence?.end_location_address,
		details?.end_location_name,
		details?.end_location_address
	);

	const resolvedExternal = resolveExternalRideMetadata(ride, details);
	const externalEventUrl = safeTrim(resolvedExternal?.external_event_url);
	const externalOrganizerName = safeTrim(resolvedExternal?.external_organizer_name);

	const isUnclaimed = !ride.host_user_id && !ride.host_group_id;
	const isImportedUnclaimed = isUnclaimed && Boolean(safeTrim(ride.source_event_id));
	const externalLink = classifyExternalRideUrl(
		externalEventUrl || (isUnclaimed ? details?.external_group_url : null)
	);
	const externalRegistrationLabel = externalLink?.heroLabel || '';
	const registrationUrl = externalLink?.url || '';
	const isRecurringSeries =
		Boolean(ride.is_recurring) ||
		(Array.isArray(embeddedOccurrences) && embeddedOccurrences.length > 1);
	const claimActionLabel = isRecurringSeries ? 'Claim Ride Series' : 'Claim Ride';

	/** @type {'external_register' | 'external_info' | 'unclaimed_imported' | 'unclaimed' | 'local_rsvp' | 'closed'} */
	let participationMode = 'local_rsvp';
	let participationSummary = '';
	let participationLine = '';
	/** @type {{ url: string; label: string; reason: string }} */
	let actionTarget = {
		url,
		label: `View ${clipClean(ride.title, 36)}`,
		reason: 'Currently open ride page.'
	};

	if (externalLink?.isRegistration) {
		participationMode = 'external_register';
		const claimSuffix = isUnclaimed
			? ` This listing is unclaimed on 3FP (${claimActionLabel} available for organizers on ${url}).`
			: '';
		participationSummary = `Registration: ${externalRegistrationLabel} at ${registrationUrl} (on-page 3FP RSVP is not used).`;
		participationLine = `Participation / RSVP: External registration only — use "${externalRegistrationLabel}" (${registrationUrl}); 3FP on-page RSVP is disabled.${claimSuffix}`;
		actionTarget = /^https:\/\//i.test(registrationUrl)
			? {
					url: registrationUrl,
					label: externalRegistrationLabel,
					reason: `External registration for ${clipClean(ride.title, 48)}.`
				}
			: {
					url,
					label: externalRegistrationLabel,
					reason: 'Currently open ride page.'
				};
	} else if (isUnclaimed) {
		participationMode = isImportedUnclaimed ? 'unclaimed_imported' : 'unclaimed';
		const listingLabel = isImportedUnclaimed ? 'Unclaimed imported listing' : 'Unclaimed listing';
		participationSummary = `RSVP: ${listingLabel} — on-page 3FP RSVP is disabled until an organizer clicks "${claimActionLabel}" on ${url}.`;
		participationLine = `Participation / RSVP: ${listingLabel} — on-page 3FP RSVP is disabled until an organizer claims it via "${claimActionLabel}" on ${url}.`;
		actionTarget = {
			url,
			label: claimActionLabel,
			reason: `Claim this listing on ${url} to enable 3FP RSVPs.`
		};
	} else if (externalEventUrl && externalLink) {
		participationMode = 'external_info';
		participationSummary = `3FP RSVP is disabled. Use "${externalLink.heroLabel}" for more information.`;
		participationLine = `Participation / RSVP: ${participationSummary}`;
		if (externalLink.url.startsWith('https://')) {
			actionTarget = {
				url: externalLink.url,
				label: externalLink.heroLabel,
				reason: 'External link shown on the ride page.'
			};
		}
	} else if (activeOccurrence) {
		participationSummary = `RSVP on this 3FP page (${url}) using the on-page RSVP controls.`;
		participationLine = `Participation / RSVP: On-page 3FP RSVP is enabled on ${url} (Going, Maybe, or Can't go; log in if prompted).`;
	} else {
		participationMode = 'closed';
		participationSummary = 'No upcoming occurrence is accepting RSVPs.';
		participationLine = `Participation / RSVP: ${participationSummary}`;
	}

	const lines = [`Active page: Published Ride (${url})`, `Ride title: ${safeTrim(ride.title)}`];
	if (
		occurrenceTitleOverride &&
		occurrenceTitleOverride.toLowerCase() !== safeTrim(ride.title).toLowerCase()
	) {
		lines.push(
			`${isSelectedOccurrence ? 'Selected occurrence title' : 'Next scheduled occurrence title'}: ${clipClean(occurrenceTitleOverride, 180)}`
		);
	}
	if (hostGroup?.name && hostGroup.is_published !== false) {
		const gSlug = safeTrim(hostGroup.slug);
		lines.push(`Hosted by: ${safeTrim(hostGroup.name)}${gSlug ? ` (/groups/${gSlug})` : ''}`);
	} else if (externalOrganizerName) {
		lines.push(`Organizer: ${clipClean(externalOrganizerName, 140)}`);
	}
	lines.push(participationLine);
	if (startWhen) {
		lines.push(
			`${isSelectedOccurrence ? 'Selected ride start' : 'Next scheduled ride start'}: ${startWhen}`
		);
	}
	if (startWhere) lines.push(`Start location: ${clipClean(startWhere, 220)}`);
	if (endWhere) lines.push(`Finish location: ${clipClean(endWhere, 220)}`);
	if (details) {
		const specParts = [];
		if (
			Number.isFinite(Number(details.estimated_distance_miles)) &&
			Number(details.estimated_distance_miles) > 0
		) {
			specParts.push(`${Number(details.estimated_distance_miles)} miles`);
		}
		if (
			Number.isFinite(Number(details.estimated_duration_minutes)) &&
			Number(details.estimated_duration_minutes) > 0
		) {
			specParts.push(`${Number(details.estimated_duration_minutes)} min`);
		}
		if (
			Number.isFinite(Number(details.elevation_gain_feet)) &&
			Number(details.elevation_gain_feet) > 0
		) {
			specParts.push(`${Number(details.elevation_gain_feet)} ft climbing`);
		}
		if (typeof details.is_no_drop === 'boolean') {
			specParts.push(details.is_no_drop ? 'No-drop policy' : 'Drop ride');
		}
		if (details.waiver_required === true) {
			specParts.push('Waiver required');
		}
		if (specParts.length) {
			lines.push(`Ride specs: ${specParts.join(' · ')}`);
		}
		if (safeTrim(details.pace_notes)) {
			lines.push(`Pace notes: ${clipClean(details.pace_notes, 200)}`);
		}
		if (Array.isArray(details.surface_types) && details.surface_types.length) {
			lines.push(`Surfaces: ${details.surface_types.filter(Boolean).join(', ')}`);
		}
		if (Array.isArray(details.bike_suitability) && details.bike_suitability.length) {
			lines.push(`Bikes: ${details.bike_suitability.filter(Boolean).join(', ')}`);
		}
		if (safeTrim(details.accessibility_notes)) {
			lines.push(`Accessibility: ${clipClean(details.accessibility_notes, 180)}`);
		}
	}
	if (safeTrim(ride.summary)) {
		lines.push(`Summary: ${clipClean(stripMarkdown(ride.summary), 320)}`);
	}
	if (safeTrim(ride.description)) {
		lines.push(`Details: ${clipClean(stripMarkdown(ride.description), 560)}`);
	}

	const summaryPieces = [
		clipClean(safeTrim(ride.summary) || stripMarkdown(ride.description || ''), 170),
		startWhen
			? `${isSelectedOccurrence ? 'Selected ride starts' : 'Next scheduled ride starts'} ${startWhen}.`
			: '',
		startWhere ? `Meet at ${clipClean(startWhere, 120)}.` : '',
		participationSummary
	].filter(Boolean);

	return {
		kind: 'ride',
		pathname: url,
		url,
		navLabel: `View ${clipClean(ride.title, 36)}`,
		title: safeTrim(ride.title),
		subtitle: startWhere || null,
		selectedOccurrenceId:
			selectedFuture?.id !== null && selectedFuture?.id !== undefined
				? String(selectedFuture.id)
				: null,
		participationMode,
		externalEventUrl: externalEventUrl || null,
		externalOrganizerName: externalOrganizerName || null,
		isUnclaimed,
		isImportedUnclaimed,
		actionTarget,
		summary: clipClean(summaryPieces.join(' '), 480) || `${safeTrim(ride.title)} group ride.`,
		text: capCurrentPageContextText(lines.join('\n'))
	};
}

/**
 * @param {any} supabase
 * @param {string} slug
 */
async function resolveVolunteerPageContext(supabase, slug) {
	if (!supabase || typeof supabase.from !== 'function') return null;

	let q = supabase
		.from('volunteer_events')
		.select(
			'id,slug,title,summary,description,event_start,event_end,timezone,location_name,location_address,max_volunteers,host_group_id,status'
		);
	if (typeof q.eq === 'function') {
		q = q.eq('slug', slug).eq('status', 'published');
	}
	const event = await safeMaybeSingle(q);
	if (!event || (event.status && event.status !== 'published') || !safeTrim(event.title)) {
		return null;
	}

	let oppsQuery = supabase
		.from('volunteer_opportunities')
		.select('id,title,description,location_name');
	if (typeof oppsQuery?.eq === 'function') {
		oppsQuery = oppsQuery.eq('event_id', event.id);
	}
	if (typeof oppsQuery?.limit === 'function') {
		oppsQuery = oppsQuery.limit(6);
	}

	/** @type {Promise<any>} */
	let hostGroupPromise = Promise.resolve(null);
	if (event.host_group_id) {
		let gq = supabase.from('groups').select('slug,name,city,state_region,is_published');
		if (typeof gq?.eq === 'function') {
			gq = gq.eq('id', event.host_group_id).eq('is_published', true);
		}
		hostGroupPromise = safeMaybeSingle(gq);
	}

	const [opportunities, hostGroup] = await Promise.all([safeList(oppsQuery), hostGroupPromise]);

	const eventSlug = safeTrim(event.slug) || slug;
	const url = `/volunteer/${encodeURIComponent(eventSlug)}`;
	const whenLabel = formatDateLabel(event.event_start, event.timezone);
	const whereLabel = [safeTrim(event.location_name), safeTrim(event.location_address)]
		.filter(Boolean)
		.join(', ');

	const lines = [
		`Active page: Published Volunteer Event (${url})`,
		`Event title: ${safeTrim(event.title)}`
	];
	if (hostGroup?.name && hostGroup.is_published !== false) {
		const gSlug = safeTrim(hostGroup.slug);
		lines.push(`Hosted by: ${safeTrim(hostGroup.name)}${gSlug ? ` (/groups/${gSlug})` : ''}`);
	}
	if (whenLabel) lines.push(`Starts: ${whenLabel}`);
	if (whereLabel) lines.push(`Location: ${clipClean(whereLabel, 220)}`);
	if (Number.isFinite(Number(event.max_volunteers)) && Number(event.max_volunteers) > 0) {
		lines.push(`Capacity: up to ${Number(event.max_volunteers)} volunteers`);
	}
	if (safeTrim(event.summary)) {
		lines.push(`Summary: ${clipClean(stripMarkdown(event.summary), 300)}`);
	}
	if (safeTrim(event.description)) {
		lines.push(`Details: ${clipClean(stripMarkdown(event.description), 520)}`);
	}
	if (opportunities.length > 0) {
		const roleSummaries = opportunities
			.slice(0, 5)
			.map((opp) => {
				const roleTitle = safeTrim(opp.title);
				const roleDesc = clipClean(stripMarkdown(opp.description || ''), 90);
				return roleDesc ? `${roleTitle} (${roleDesc})` : roleTitle;
			})
			.filter(Boolean);
		if (roleSummaries.length) {
			lines.push(`Volunteer roles: ${clipClean(roleSummaries.join('; '), 420)}`);
		}
	}

	const summaryPieces = [
		safeTrim(event.summary) || clipClean(stripMarkdown(event.description || ''), 220),
		whenLabel ? `Scheduled for ${whenLabel}.` : '',
		whereLabel ? `Location: ${clipClean(whereLabel, 140)}.` : ''
	].filter(Boolean);

	return {
		kind: 'volunteer',
		pathname: url,
		url,
		navLabel: `View ${clipClean(event.title, 36)}`,
		title: safeTrim(event.title),
		subtitle: whereLabel || null,
		summary: clipClean(summaryPieces.join(' '), 420) || `${safeTrim(event.title)} volunteer event.`,
		text: capCurrentPageContextText(lines.join('\n'))
	};
}

/**
 * Resolve non-PII Road ID bracelet page context.
 *
 * SECURITY / PRIVACY INVARIANT:
 * Only queries `qr_codes(code, profile_id)` to check whether the bracelet code is
 * claimed or unclaimed. NEVER reads or forwards `road_id_profiles`, `profiles`,
 * `emergency_contacts`, rider names, phone numbers, blood types, allergies, or medications.
 *
 * @param {any} dbClient
 * @param {string} rawCode
 */
async function resolveRoadIdPageContext(dbClient, rawCode) {
	if (!ROAD_ID_CODE_PATTERN.test(rawCode)) return null;

	let qrRow = null;
	if (dbClient && typeof dbClient.from === 'function') {
		let q = dbClient.from('qr_codes').select('code,profile_id');
		if (typeof q?.eq === 'function') {
			q = q.eq('code', rawCode);
		}
		qrRow = await safeMaybeSingle(q);
		if (!qrRow && isDigitalRoadIdCode(rawCode) && rawCode !== rawCode.toLowerCase()) {
			let lowerQuery = dbClient.from('qr_codes').select('code,profile_id');
			if (typeof lowerQuery?.eq === 'function') {
				lowerQuery = lowerQuery.eq('code', rawCode.toLowerCase());
			}
			qrRow = await safeMaybeSingle(lowerQuery);
		}
	}

	const rawRowCode = qrRow ? safeTrim(qrRow.code) : '';
	const hasLinkedOwner = Boolean(rawRowCode && qrRow?.profile_id);
	const codeFound = Boolean(rawRowCode && (hasLinkedOwner || !isDigitalRoadIdCode(rawRowCode)));
	const claimed = Boolean(codeFound && hasLinkedOwner);
	const claimStatusLabel = !codeFound
		? 'Unregistered or example code (not linked to an active rider profile)'
		: claimed
			? 'Claimed bracelet (linked to an active Road ID emergency profile; responder medical/contact fields remain strictly on-page and redacted from AI)'
			: 'Unclaimed bracelet (ready for a rider to scan, sign in, and activate at /roadid)';

	const url = `/roadid/${encodeURIComponent(rawCode)}`;
	const lines = [
		`Active page: 3 Feet Please Road ID Bracelet Responder & Safety Page (${url})`,
		`Bracelet status: ${claimStatusLabel}`,
		'Privacy boundary: Rider name, phone, blood type, allergies, medications, and emergency contacts are never shared with AI models. Direct first responders to read the on-page Emergency Responder card directly.',
		'On-page Crash Response Checklist:',
		...ROAD_ID_CRASH_CHECKLIST_STEPS,
		ROAD_ID_ALERT_SUMMARY
	];

	const statusSummary = !codeFound
		? `Road ID page \`${url}\` displays the 5-step **Crash Response** checklist and **A.L.E.R.T.** safety guide (this bracelet code is not currently registered to an active rider).`
		: claimed
			? `This **In Case** Road ID bracelet (\`${url}\`) is **claimed**. First responders can view emergency details directly on the page card (kept private from AI) and follow the 5-step **Crash Response** checklist: check injuries/call 911, move to safety, exchange driver info, document the scene, and follow up.`
			: `This **In Case** Road ID bracelet (\`${url}\`) is **unclaimed** and ready to link to a 3 Feet Please account. The page also includes the 5-step **Crash Response** checklist (check injuries/call 911, move out of traffic, exchange driver info, document everything, and follow up).`;

	return {
		kind: 'roadid',
		pathname: url,
		url,
		navLabel: 'Open Road ID Hub',
		title: claimed ? 'Claimed Road ID Bracelet' : 'Road ID Bracelet & Crash Checklist',
		subtitle: claimed
			? 'Claimed bracelet'
			: codeFound
				? 'Unclaimed bracelet'
				: 'Road ID safety card',
		claimed,
		codeFound,
		checklistSteps: ROAD_ID_CRASH_CHECKLIST_STEPS,
		summary: statusSummary,
		text: capCurrentPageContextText(lines.join('\n'))
	};
}

/**
 * Ground `/learn/[slug]`, `/learn/safer-cycling-better-messages`, and `/learn/safe-passing-laws`
 * when using the `Discover` tab.
 * Enforces `canAccessLearnAiArticle` and published/placeholder checks.
 *
 * @param {any} supabase
 * @param {string} slug
 * @param {any} user
 */
async function resolveLearnPageContext(supabase, slug, user) {
	if (isProtectedLearnCatalogSlug(slug)) {
		const staticEntry = resolveStaticLearnCatalogEntryBySlugOrId({ slug });
		if (!staticEntry) return null;
		const card = staticEntry.card;
		const canonicalSlug = safeTrim(card.slug) || slug;
		const url = `/learn/${canonicalSlug}`;
		const pageKindLabel =
			canonicalSlug === SAFE_PASSING_LAWS_SLUG
				? 'Learn Safe-Passing Laws Directory'
				: 'Learn Research Report';
		const takeaways = Array.isArray(card.key_takeaways) ? card.key_takeaways.slice(0, 5) : [];
		const headings = (staticEntry.chunks || [])
			.map((chunk) => safeTrim(chunk.heading))
			.filter((h) => h && h.toLowerCase() !== 'overview')
			.slice(0, 8);
		const lines = [
			`Active page: ${pageKindLabel} (${url})`,
			`Title: ${safeTrim(card.title)}`,
			`Category: ${safeTrim(card.category_name) || 'Education'}`,
			`Summary: ${clipClean(card.summary || card.reader_summary || '', 420)}`
		];
		if (takeaways.length) {
			lines.push(`Key takeaways: ${clipClean(takeaways.join(' | '), 650)}`);
		}
		if (headings.length) {
			lines.push(`Sections: ${clipClean(headings.join('; '), 360)}`);
		}
		return {
			kind: 'learn',
			pathname: url,
			url,
			navLabel: `Open ${clipClean(card.title, 34)}`,
			title: safeTrim(card.title),
			subtitle: safeTrim(card.category_name) || 'Education',
			summary: clipClean(
				`${safeTrim(card.summary || card.reader_summary)}${takeaways[0] ? ` Key takeaway: ${takeaways[0]}` : ''}`,
				420
			),
			text: capCurrentPageContextText(lines.join('\n'))
		};
	}

	if (!supabase || typeof supabase.from !== 'function') return null;

	let q = supabase
		.from('learn_articles')
		.select(
			'id,slug,title,summary,reader_summary,key_takeaways,category_name,subcategory_name,content_type,body_markdown,is_published,created_by_user_id'
		);
	if (typeof q.eq === 'function') {
		q = q.eq('slug', slug);
	}
	const article = await safeMaybeSingle(q);
	if (!article || !canAccessLearnAiArticle(article, user) || isPlaceholderLearnArticle(article)) {
		return null;
	}
	// Never expose unpublished drafts on anonymous/non-owner requests; require published status unless canAccessLearnAiArticle explicitly authorized the author.
	if (article.is_published !== true && !(user?.id && article.created_by_user_id === user.id)) {
		return null;
	}

	const articleSlug = safeTrim(article.slug) || slug;
	const url = `/learn/${encodeURIComponent(articleSlug)}`;
	const takeaways = Array.isArray(article.key_takeaways)
		? article.key_takeaways
				.map((item) => safeTrim(item))
				.filter(Boolean)
				.slice(0, 5)
		: [];
	const leadSummary = safeTrim(article.summary) || safeTrim(article.reader_summary);
	const bodyExcerpt = clipClean(stripMarkdown(article.body_markdown || ''), 700);
	const categoryLabel = [safeTrim(article.category_name), safeTrim(article.subcategory_name)]
		.filter(Boolean)
		.join(' · ');

	const lines = [`Active page: Learn Guide (${url})`, `Title: ${safeTrim(article.title)}`];
	if (categoryLabel) lines.push(`Category: ${categoryLabel}`);
	if (safeTrim(article.content_type)) lines.push(`Content type: ${safeTrim(article.content_type)}`);
	if (leadSummary) lines.push(`Summary: ${clipClean(leadSummary, 380)}`);
	if (takeaways.length) lines.push(`Key takeaways: ${clipClean(takeaways.join(' | '), 620)}`);
	if (bodyExcerpt) lines.push(`Guide excerpt: ${bodyExcerpt}`);

	return {
		kind: 'learn',
		pathname: url,
		url,
		navLabel: `Read ${clipClean(article.title, 34)}`,
		title: safeTrim(article.title),
		subtitle: categoryLabel || 'Learn guide',
		summary:
			clipClean(
				[leadSummary, takeaways[0] ? `Key takeaway: ${takeaways[0]}` : '', bodyExcerpt]
					.filter(Boolean)
					.join(' '),
				420
			) || `${safeTrim(article.title)} guide on 3 Feet Please Learn.`,
		text: capCurrentPageContextText(lines.join('\n'))
	};
}

/**
 * Resolve bounded (`<= 2,400` chars), non-PII public context for the active `pathname`
 * during `discover` assistant turns.
 *
 * @param {{
 *   pathname?: unknown,
 *   selectedOccurrenceId?: unknown,
 *   supabase?: any,
 *   serviceSupabase?: any,
 *   user?: any,
 *   now?: Date
 * }} [options]
 */
export async function resolveAssistantPageContext({
	pathname = '',
	selectedOccurrenceId = '',
	supabase = null,
	serviceSupabase = null,
	user = null,
	now = new Date()
} = {}) {
	const matched = matchAssistantDetailRoute(typeof pathname === 'string' ? pathname : '');
	if (!matched) return null;

	try {
		if (matched.kind === 'group') {
			return await resolveGroupPageContext(supabase, matched.param, now);
		}
		if (matched.kind === 'ride') {
			return await resolveRidePageContext(
				supabase,
				matched.param,
				now,
				normalizeSelectedOccurrenceId(selectedOccurrenceId)
			);
		}
		if (matched.kind === 'volunteer') {
			return await resolveVolunteerPageContext(supabase, matched.param);
		}
		if (matched.kind === 'roadid') {
			return await resolveRoadIdPageContext(serviceSupabase || supabase, matched.param);
		}
		if (matched.kind === 'learn') {
			return await resolveLearnPageContext(supabase, matched.param, user);
		}
		return null;
	} catch (err) {
		console.warn('Unable to resolve assistant page context', err?.message || err);
		return null;
	}
}
