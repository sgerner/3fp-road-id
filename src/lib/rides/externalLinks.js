/**
 * Deterministic outbound URL normalization and classification for external ride links.
 *
 * Keeps SSR free of outbound runtime HTTP requests while:
 * - Unwrapping redirect wrapper URLs (Google, Facebook/Instagram link shims, YouTube)
 * - Rejecting ephemeral Airtable attachment CDN links (`airtableusercontent.com`)
 * - Stripping common analytics/tracking query parameters
 * - Classifying links by host and path into registration events vs organizer, club,
 *   route, government, or reference pages with destination-specific UI labels
 */

/**
 * @typedef {'registration' | 'organizer' | 'club' | 'route' | 'government' | 'reference'} ExternalRideLinkKind
 */

/**
 * @typedef {{
 *   url: string;
 *   kind: ExternalRideLinkKind;
 *   isRegistration: boolean;
 *   heroLabel: string;
 *   cardLabel: string;
 * }} ExternalRideLinkClassification
 */

const MAX_REDIRECT_UNWRAP_HOPS = 3;

const TRACKING_QUERY_KEYS = new Set([
	'fbclid',
	'share_sig',
	'_branch_match_id',
	'_branch_referrer'
]);

const GOOGLE_HOST_RE = /^(?:[a-z0-9-]+\.)*google\.(?:com|[a-z]{2,3}(?:\.[a-z]{2})?)$/i;
const EVENTBRITE_HOST_RE = /^(?:[a-z0-9-]+\.)*eventbrite\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;

const EXPLICIT_REGISTRATION_SEGMENT_RE =
	/^(?:register|registration|rsvp|signup|sign-up|tickets?|entry)$/i;

/**
 * @param {unknown} value
 * @returns {string}
 */
function trimText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {string} hostname
 * @returns {boolean}
 */
function isRejectedExternalHostname(hostname) {
	const lower = hostname.toLowerCase();
	return lower === 'airtableusercontent.com' || lower.endsWith('.airtableusercontent.com');
}

/**
 * @param {string} key
 * @returns {boolean}
 */
function isTrackingQueryParam(key) {
	const lower = key.toLowerCase();
	return lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower);
}

/**
 * Decodes a redirect target query parameter if it was percent-encoded an extra time.
 *
 * @param {string} rawTarget
 * @returns {string}
 */
function normalizeRedirectCandidate(rawTarget) {
	let candidate = trimText(rawTarget);
	if (!candidate) return '';
	if (!/^https?:\/\//i.test(candidate) && /^https?%3a%2f%2f/i.test(candidate)) {
		try {
			candidate = trimText(decodeURIComponent(candidate));
		} catch {
			return '';
		}
	}
	return candidate;
}

/**
 * Inspects `parsed` to determine whether it is a known redirect shim URL.
 * Returns `{ isWrapper: true, target }` when matched (where `target` may be empty if invalid),
 * or `{ isWrapper: false, target: '' }` when `parsed` is a normal URL.
 *
 * @param {URL} parsed
 * @returns {{ isWrapper: boolean; target: string }}
 */
function inspectRedirectWrapper(parsed) {
	const host = parsed.hostname.toLowerCase();
	const bareHost = host.replace(/^www\./i, '');
	const pathname = parsed.pathname || '/';

	if (GOOGLE_HOST_RE.test(host) && /^\/url\/?$/i.test(pathname)) {
		const rawTarget = parsed.searchParams.get('q') ?? parsed.searchParams.get('url') ?? '';
		return { isWrapper: true, target: normalizeRedirectCandidate(rawTarget) };
	}

	if (
		host === 'l.facebook.com' ||
		host === 'lm.facebook.com' ||
		host === 'l.instagram.com' ||
		((bareHost === 'facebook.com' || host === 'm.facebook.com') &&
			/^\/flx\/warn\/?$/i.test(pathname))
	) {
		const rawTarget = parsed.searchParams.get('u') ?? parsed.searchParams.get('url') ?? '';
		return { isWrapper: true, target: normalizeRedirectCandidate(rawTarget) };
	}

	if (
		(bareHost === 'youtube.com' || host === 'm.youtube.com') &&
		/^\/redirect\/?$/i.test(pathname)
	) {
		const rawTarget = parsed.searchParams.get('q') ?? parsed.searchParams.get('url') ?? '';
		return { isWrapper: true, target: normalizeRedirectCandidate(rawTarget) };
	}

	return { isWrapper: false, target: '' };
}

/**
 * Validates and normalizes an external ride URL:
 * - Requires `http:` or `https:` protocol, non-empty hostname, and no whitespace
 * - Unwraps Google / Facebook / Instagram / YouTube redirect wrappers
 * - Rejects ephemeral `airtableusercontent.com` attachment links
 * - Strips `utm_*`, `fbclid`, `share_sig`, `_branch_match_id`, and `_branch_referrer`
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeExternalRideUrl(value) {
	let currentRaw = trimText(value);
	if (!currentRaw || /\s/.test(currentRaw)) return null;

	/** @type {URL | null} */
	let parsed = null;
	let didModify = false;

	for (let hop = 0; hop <= MAX_REDIRECT_UNWRAP_HOPS; hop += 1) {
		if (!currentRaw || /\s/.test(currentRaw)) return null;
		try {
			parsed = new URL(currentRaw);
		} catch {
			return null;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		if (!parsed.hostname || isRejectedExternalHostname(parsed.hostname)) return null;

		const wrapper = inspectRedirectWrapper(parsed);
		if (!wrapper.isWrapper) break;
		if (hop === MAX_REDIRECT_UNWRAP_HOPS || !wrapper.target) return null;
		currentRaw = wrapper.target;
		didModify = true;
	}

	if (!parsed) return null;

	/** @type {string[]} */
	const keysToDelete = [];
	for (const key of parsed.searchParams.keys()) {
		if (isTrackingQueryParam(key)) {
			keysToDelete.push(key);
		}
	}
	if (keysToDelete.length > 0) {
		for (const key of new Set(keysToDelete)) {
			parsed.searchParams.delete(key);
		}
		didModify = true;
	}

	return didModify ? parsed.toString() : currentRaw;
}

/**
 * @param {string} host
 * @returns {boolean}
 */
function isGovernmentHost(host) {
	return (
		/\.(?:gov|mil)$/i.test(host) ||
		/\.(?:gov|mil)\.[a-z]{2}$/i.test(host) ||
		/\.state\.[a-z]{2}\.us$/i.test(host) ||
		/^(?:ci|co)\.[a-z0-9-]+\.[a-z]{2}\.us$/i.test(host)
	);
}

/**
 * Classifies a normalized outbound ride URL by host and path into registration events vs
 * organizer, club, route, government, or reference pages.
 *
 * @param {unknown} value
 * @returns {ExternalRideLinkClassification | null}
 */
export function classifyExternalRideUrl(value) {
	const normalized = normalizeExternalRideUrl(value);
	if (!normalized) return null;

	/** @type {URL} */
	let parsed;
	try {
		parsed = new URL(normalized);
	} catch {
		return null;
	}

	const rawHost = parsed.hostname.toLowerCase();
	const host = rawHost.replace(/^www\./i, '');
	const pathname = parsed.pathname || '/';
	const segments = pathname
		.split('/')
		.map((part) => part.trim())
		.filter(Boolean);
	const lowerSegments = segments.map((part) => part.toLowerCase());

	// 1. Government & public agency pages
	if (isGovernmentHost(host)) {
		return {
			url: normalized,
			kind: 'government',
			isRegistration: false,
			heroLabel: 'View official page',
			cardLabel: 'Official page'
		};
	}

	// 2. Route, GPS, and map platforms / downloadable GPS files
	if (/\.(?:gpx|tcx|fit|kml|kmz)$/i.test(pathname)) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'Download route file',
			cardLabel: 'Route file'
		};
	}

	if (host === 'ridewithgps.com' || host.endsWith('.ridewithgps.com') || host === 'rwgps.com') {
		if (lowerSegments[0] === 'routes' || lowerSegments[0] === 'trips') {
			return {
				url: normalized,
				kind: 'route',
				isRegistration: false,
				heroLabel: 'View route on Ride with GPS',
				cardLabel: 'Ride with GPS route'
			};
		}
		if (lowerSegments[0] === 'clubs' || lowerSegments[0] === 'organizations') {
			return {
				url: normalized,
				kind: 'club',
				isRegistration: false,
				heroLabel: 'View on Ride with GPS',
				cardLabel: 'Ride with GPS'
			};
		}
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View on Ride with GPS',
			cardLabel: 'Ride with GPS'
		};
	}

	if (host === 'strava.com' || host.endsWith('.strava.com')) {
		if (
			lowerSegments[0] === 'routes' ||
			lowerSegments[0] === 'segments' ||
			lowerSegments[0] === 'activities'
		) {
			return {
				url: normalized,
				kind: 'route',
				isRegistration: false,
				heroLabel: 'View route on Strava',
				cardLabel: 'Strava route'
			};
		}
		if (lowerSegments[0] === 'clubs') {
			return {
				url: normalized,
				kind: 'club',
				isRegistration: false,
				heroLabel: 'View Strava club',
				cardLabel: 'Strava club'
			};
		}
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on Strava',
			cardLabel: 'Strava'
		};
	}

	if (
		host === 'komoot.com' ||
		host.endsWith('.komoot.com') ||
		host === 'komoot.de' ||
		host.endsWith('.komoot.de')
	) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View route on Komoot',
			cardLabel: 'Komoot route'
		};
	}

	if (
		host === 'connect.garmin.com' ||
		((host === 'garmin.com' || host.endsWith('.garmin.com')) && /\/courses?\b/i.test(pathname))
	) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View route on Garmin Connect',
			cardLabel: 'Garmin route'
		};
	}

	if (host === 'mapmyride.com' || host.endsWith('.mapmyride.com')) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View route on MapMyRide',
			cardLabel: 'MapMyRide route'
		};
	}

	if (host === 'trailforks.com' || host.endsWith('.trailforks.com')) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View on Trailforks',
			cardLabel: 'Trailforks'
		};
	}

	if (host === 'alltrails.com' || host.endsWith('.alltrails.com')) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View route on AllTrails',
			cardLabel: 'AllTrails route'
		};
	}

	if (
		host === 'maps.app.goo.gl' ||
		(host === 'goo.gl' && lowerSegments[0] === 'maps') ||
		(GOOGLE_HOST_RE.test(rawHost) && lowerSegments[0] === 'maps')
	) {
		return {
			url: normalized,
			kind: 'route',
			isRegistration: false,
			heroLabel: 'View map',
			cardLabel: 'Route map'
		};
	}

	// 3. Meetup: specific `/events/<id>` is registration; group homepages/indexes are club pages
	if (host === 'meetu.ps') {
		if (segments.length >= 1) {
			return {
				url: normalized,
				kind: 'registration',
				isRegistration: true,
				heroLabel: 'Register on Meetup',
				cardLabel: 'Register on Meetup'
			};
		}
		return {
			url: normalized,
			kind: 'club',
			isRegistration: false,
			heroLabel: 'View Meetup group',
			cardLabel: 'Meetup group'
		};
	}

	if (host === 'meetup.com' || host.endsWith('.meetup.com')) {
		const eventsIdx = lowerSegments.indexOf('events');
		const eventIdSegment = eventsIdx !== -1 ? (lowerSegments[eventsIdx + 1] ?? '') : '';
		const isSpecificMeetupEvent =
			Boolean(eventIdSegment) &&
			eventIdSegment !== 'past' &&
			eventIdSegment !== 'calendar' &&
			eventIdSegment !== 'rss';
		if (isSpecificMeetupEvent) {
			return {
				url: normalized,
				kind: 'registration',
				isRegistration: true,
				heroLabel: 'Register on Meetup',
				cardLabel: 'Register on Meetup'
			};
		}
		return {
			url: normalized,
			kind: 'club',
			isRegistration: false,
			heroLabel: 'View Meetup group',
			cardLabel: 'Meetup group'
		};
	}

	// 4. Social, community, and aggregator reference hosts
	if (host === 'instagram.com' || host.endsWith('.instagram.com') || host === 'instagr.am') {
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on Instagram',
			cardLabel: 'Instagram'
		};
	}

	if (
		host === 'facebook.com' ||
		host.endsWith('.facebook.com') ||
		host === 'fb.com' ||
		host === 'fb.me'
	) {
		if (lowerSegments[0] === 'groups') {
			return {
				url: normalized,
				kind: 'club',
				isRegistration: false,
				heroLabel: 'View Facebook group',
				cardLabel: 'Facebook group'
			};
		}
		if (lowerSegments[0] === 'events' && segments.length >= 2) {
			return {
				url: normalized,
				kind: 'organizer',
				isRegistration: false,
				heroLabel: 'View Facebook event',
				cardLabel: 'Facebook event'
			};
		}
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on Facebook',
			cardLabel: 'Facebook'
		};
	}

	if (host === 'threads.net' || host.endsWith('.threads.net')) {
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on Threads',
			cardLabel: 'Threads'
		};
	}

	if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on TikTok',
			cardLabel: 'TikTok'
		};
	}

	if (
		host === 'x.com' ||
		host.endsWith('.x.com') ||
		host === 'twitter.com' ||
		host.endsWith('.twitter.com')
	) {
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on X',
			cardLabel: 'X'
		};
	}

	if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View on YouTube',
			cardLabel: 'YouTube'
		};
	}

	if (host === 'discord.gg' || host === 'discord.com' || host.endsWith('.discord.com')) {
		return {
			url: normalized,
			kind: 'club',
			isRegistration: false,
			heroLabel: 'Join Discord',
			cardLabel: 'Discord'
		};
	}

	if (host === 'reddit.com' || host.endsWith('.reddit.com')) {
		return {
			url: normalized,
			kind: 'club',
			isRegistration: false,
			heroLabel: 'View on Reddit',
			cardLabel: 'Reddit'
		};
	}

	if (host === 'linktr.ee' || host === 'beacons.ai' || host === 'bio.site') {
		return {
			url: normalized,
			kind: 'organizer',
			isRegistration: false,
			heroLabel: 'View organizer links',
			cardLabel: 'Organizer links'
		};
	}

	if (host === 'weeklyrides.com' || host.endsWith('.weeklyrides.com')) {
		return {
			url: normalized,
			kind: 'reference',
			isRegistration: false,
			heroLabel: 'View on WeeklyRides',
			cardLabel: 'WeeklyRides'
		};
	}

	if (/\.pdf$/i.test(pathname)) {
		return {
			url: normalized,
			kind: 'reference',
			isRegistration: false,
			heroLabel: 'View event flyer',
			cardLabel: 'Event flyer'
		};
	}

	// 5. Dedicated registration platforms
	if (host === 'bikereg.com' || host.endsWith('.bikereg.com')) {
		if (segments.length === 0) {
			return {
				url: normalized,
				kind: 'organizer',
				isRegistration: false,
				heroLabel: 'View on BikeReg',
				cardLabel: 'BikeReg'
			};
		}
		return {
			url: normalized,
			kind: 'registration',
			isRegistration: true,
			heroLabel: 'Register on BikeReg',
			cardLabel: 'Register on BikeReg'
		};
	}

	if (EVENTBRITE_HOST_RE.test(rawHost)) {
		if (
			segments.length === 0 ||
			lowerSegments[0] === 'o' ||
			lowerSegments[0] === 'org' ||
			lowerSegments[0] === 'd' ||
			lowerSegments[0] === 'b'
		) {
			return {
				url: normalized,
				kind: 'organizer',
				isRegistration: false,
				heroLabel: 'View Eventbrite organizer',
				cardLabel: 'Eventbrite organizer'
			};
		}
		return {
			url: normalized,
			kind: 'registration',
			isRegistration: true,
			heroLabel: 'Register on Eventbrite',
			cardLabel: 'Register on Eventbrite'
		};
	}

	if (host === 'lu.ma' || host === 'luma.com' || host.endsWith('.luma.com')) {
		if (
			segments.length === 0 ||
			lowerSegments[0] === 'user' ||
			lowerSegments[0] === 'u' ||
			lowerSegments[0] === 'calendar' ||
			lowerSegments[0] === 'discover'
		) {
			return {
				url: normalized,
				kind: 'organizer',
				isRegistration: false,
				heroLabel: 'View Luma calendar',
				cardLabel: 'Luma calendar'
			};
		}
		return {
			url: normalized,
			kind: 'registration',
			isRegistration: true,
			heroLabel: 'Register on Luma',
			cardLabel: 'Register on Luma'
		};
	}

	if (
		host === 'runsignup.com' ||
		host.endsWith('.runsignup.com') ||
		host === 'bikesignup.com' ||
		host.endsWith('.bikesignup.com')
	) {
		if (lowerSegments[0] === 'club' || lowerSegments[0] === 'clubs') {
			return {
				url: normalized,
				kind: 'club',
				isRegistration: false,
				heroLabel: 'View club page',
				cardLabel: 'Club page'
			};
		}
		if (segments.length > 0) {
			return {
				url: normalized,
				kind: 'registration',
				isRegistration: true,
				heroLabel: 'View event & register',
				cardLabel: 'External registration'
			};
		}
	}

	if (
		(host === 'partiful.com' && lowerSegments[0] === 'e' && segments.length >= 2) ||
		((host === 'mobilize.us' || host.endsWith('.mobilize.us')) &&
			lowerSegments.includes('event')) ||
		((host === 'usacycling.org' || host.endsWith('.usacycling.org')) &&
			lowerSegments[0] === 'events' &&
			segments.length >= 2) ||
		host === 'events.humanitix.com' ||
		host === 'tickettailor.com' ||
		host.endsWith('.tickettailor.com') ||
		host === 'zeffy.com' ||
		host.endsWith('.zeffy.com') ||
		(host === 'active.com' && segments.length >= 1)
	) {
		return {
			url: normalized,
			kind: 'registration',
			isRegistration: true,
			heroLabel: 'View event & register',
			cardLabel: 'External registration'
		};
	}

	// 6. Custom-domain registration / event detail paths vs club / organizer pages
	const hasExplicitRegistrationSegment = lowerSegments.some((part) =>
		EXPLICIT_REGISTRATION_SEGMENT_RE.test(part)
	);
	const isSpecificEventInstancePath =
		segments.length >= 2 &&
		(lowerSegments[0] === 'event' ||
			lowerSegments[0] === 'events' ||
			lowerSegments[0] === 'race' ||
			lowerSegments[0] === 'races' ||
			lowerSegments[0] === 'calendar' ||
			(host.startsWith('calendar.') &&
				(lowerSegments[0] === 'ride' || lowerSegments[0] === 'rides')));

	if (hasExplicitRegistrationSegment || isSpecificEventInstancePath) {
		return {
			url: normalized,
			kind: 'registration',
			isRegistration: true,
			heroLabel: 'View event & register',
			cardLabel: 'External registration'
		};
	}

	if (
		lowerSegments.some(
			(part) => part === 'club' || part === 'clubs' || part === 'group' || part === 'groups'
		)
	) {
		return {
			url: normalized,
			kind: 'club',
			isRegistration: false,
			heroLabel: 'View club page',
			cardLabel: 'Club page'
		};
	}

	return {
		url: normalized,
		kind: 'organizer',
		isRegistration: false,
		heroLabel: 'View organizer site',
		cardLabel: 'Organizer website'
	};
}

/**
 * Returns `true` when `value` normalizes to a valid registration event URL.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isExternalRegistrationUrl(value) {
	return Boolean(classifyExternalRideUrl(value)?.isRegistration);
}
