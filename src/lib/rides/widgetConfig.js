const VIEW_OPTIONS = ['list', 'calendar', 'map'];
const THEME_OPTIONS = ['light', 'dark', 'auto'];
const DENSITY_OPTIONS = ['comfortable', 'compact'];
const MAX_TEXT_LENGTH = 240;
const MAX_ORGANIZATION_SLUG_LENGTH = 120;
const MAX_EXCLUDED_RIDES = 50;
const MAX_EXCLUDED_SLUG_LENGTH = 120;

export const DEFAULT_RIDE_WIDGET_RADIUS_MILES = 25;
export const DEFAULT_RIDE_WIDGET_HEIGHT = 880;
export const MIN_RIDE_WIDGET_HEIGHT = 400;
export const MAX_RIDE_WIDGET_HEIGHT = 2400;

export const DEFAULT_RIDE_WIDGET_CONFIG = Object.freeze({
	organizationSlug: '',
	location: '',
	city: '',
	state: '',
	near: '',
	radiusMiles: null,
	latitude: null,
	longitude: null,
	defaultTab: 'list',
	theme: 'auto',
	density: 'comfortable',
	iframeHeight: DEFAULT_RIDE_WIDGET_HEIGHT,
	showUserFilters: true,
	showAddButton: true,
	prefixCity: false,
	difficultyColors: true,
	excludeRideSlugs: []
});

function safeTrim(value, maxLength = MAX_TEXT_LENGTH) {
	if (value === null || value === undefined) return '';
	return String(value).trim().slice(0, maxLength);
}

function toFiniteNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function clamp(value, min, max) {
	return Math.min(max, Math.max(min, value));
}

function normalizeBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value !== 0;
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase();
		if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
		if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
	}
	return fallback;
}

function normalizeSlugList(value) {
	const source = Array.isArray(value)
		? value.slice(0, MAX_EXCLUDED_RIDES)
		: safeTrim(value, MAX_EXCLUDED_RIDES * (MAX_EXCLUDED_SLUG_LENGTH + 1)).split(',');
	return Array.from(
		new Set(
			source.map((entry) => safeTrim(entry, MAX_EXCLUDED_SLUG_LENGTH).toLowerCase()).filter(Boolean)
		)
	).slice(0, MAX_EXCLUDED_RIDES);
}

function normalizeChoice(value, allowed, fallback) {
	return allowed.includes(value) ? value : fallback;
}

function normalizeLatLng(value, min, max) {
	const numeric = toFiniteNumber(value);
	if (numeric === null) return null;
	if (numeric < min || numeric > max) return null;
	return numeric;
}

function normalizeIframeHeight(value) {
	const numeric = toFiniteNumber(value);
	if (numeric === null || numeric <= 0) return DEFAULT_RIDE_WIDGET_HEIGHT;
	return clamp(Math.round(numeric), MIN_RIDE_WIDGET_HEIGHT, MAX_RIDE_WIDGET_HEIGHT);
}

export function normalizeRideWidgetConfig(input = {}) {
	const near = safeTrim(input.near);
	const latitude = normalizeLatLng(input.latitude, -90, 90);
	const longitude = normalizeLatLng(input.longitude, -180, 180);
	const hasCoordinates = latitude !== null && longitude !== null;
	const radius = toFiniteNumber(input.radiusMiles);
	const radiusMiles =
		radius === null || radius <= 0
			? near || hasCoordinates
				? DEFAULT_RIDE_WIDGET_RADIUS_MILES
				: null
			: clamp(Math.round(radius * 10) / 10, 1, 500);
	const locationFallback = [safeTrim(input.city), safeTrim(input.state)].filter(Boolean).join(' ');

	return {
		organizationSlug: safeTrim(input.organizationSlug, MAX_ORGANIZATION_SLUG_LENGTH).toLowerCase(),
		location: safeTrim(input.location || locationFallback),
		city: safeTrim(input.city),
		state: safeTrim(input.state, 80),
		near,
		radiusMiles,
		latitude: hasCoordinates ? latitude : null,
		longitude: hasCoordinates ? longitude : null,
		defaultTab: normalizeChoice(safeTrim(input.defaultTab).toLowerCase(), VIEW_OPTIONS, 'list'),
		theme: normalizeChoice(safeTrim(input.theme).toLowerCase(), THEME_OPTIONS, 'auto'),
		density: normalizeChoice(safeTrim(input.density).toLowerCase(), DENSITY_OPTIONS, 'comfortable'),
		iframeHeight: normalizeIframeHeight(input.iframeHeight),
		showUserFilters: normalizeBoolean(
			input.showUserFilters,
			DEFAULT_RIDE_WIDGET_CONFIG.showUserFilters
		),
		showAddButton: normalizeBoolean(input.showAddButton, DEFAULT_RIDE_WIDGET_CONFIG.showAddButton),
		prefixCity: normalizeBoolean(input.prefixCity, DEFAULT_RIDE_WIDGET_CONFIG.prefixCity),
		difficultyColors: normalizeBoolean(
			input.difficultyColors,
			DEFAULT_RIDE_WIDGET_CONFIG.difficultyColors
		),
		excludeRideSlugs: normalizeSlugList(input.excludeRideSlugs)
	};
}

export function parseRideWidgetConfigFromSearchParams(searchParams, { partial = false } = {}) {
	const parsed = {};
	const has = (key) => searchParams.has(key);
	const read = (key) => searchParams.get(key);

	if (has('org')) parsed.organizationSlug = read('org');
	if (has('location')) parsed.location = read('location');
	if (has('loc')) parsed.location = read('loc');
	if (has('city')) parsed.city = read('city');
	if (has('state')) parsed.state = read('state');
	if (has('near')) parsed.near = read('near');
	if (has('radius')) parsed.radiusMiles = read('radius');
	if (has('lat')) parsed.latitude = read('lat');
	if (has('lng')) parsed.longitude = read('lng');
	if (has('tab')) parsed.defaultTab = read('tab');
	if (has('theme')) parsed.theme = read('theme');
	if (has('density')) parsed.density = read('density');
	if (has('height')) parsed.iframeHeight = read('height');
	else if (has('h')) parsed.iframeHeight = read('h');
	if (has('filters')) parsed.showUserFilters = read('filters');
	if (has('add')) parsed.showAddButton = read('add');
	if (has('prefixCity')) parsed.prefixCity = read('prefixCity');
	if (has('difficultyColors')) parsed.difficultyColors = read('difficultyColors');
	if (has('exclude')) parsed.excludeRideSlugs = read('exclude');

	if (partial) return parsed;
	return normalizeRideWidgetConfig(parsed);
}

function shouldWriteValue(value, defaultValue) {
	if (Array.isArray(value) && Array.isArray(defaultValue)) {
		return value.join(',') !== defaultValue.join(',');
	}
	return value !== defaultValue;
}

export function buildRideWidgetSearchParams(config, { includeDefaults = false } = {}) {
	const normalized = normalizeRideWidgetConfig(config);
	const params = new URLSearchParams();

	const setIfNeeded = (key, value, defaultValue) => {
		if (!includeDefaults && !shouldWriteValue(value, defaultValue)) return;
		if (value === null || value === undefined || value === '') return;
		params.set(key, String(value));
	};

	setIfNeeded('org', normalized.organizationSlug, DEFAULT_RIDE_WIDGET_CONFIG.organizationSlug);
	setIfNeeded('location', normalized.location, DEFAULT_RIDE_WIDGET_CONFIG.location);
	setIfNeeded('city', normalized.city, DEFAULT_RIDE_WIDGET_CONFIG.city);
	setIfNeeded('state', normalized.state, DEFAULT_RIDE_WIDGET_CONFIG.state);
	setIfNeeded('near', normalized.near, DEFAULT_RIDE_WIDGET_CONFIG.near);
	setIfNeeded('radius', normalized.radiusMiles, DEFAULT_RIDE_WIDGET_CONFIG.radiusMiles);
	setIfNeeded('lat', normalized.latitude, DEFAULT_RIDE_WIDGET_CONFIG.latitude);
	setIfNeeded('lng', normalized.longitude, DEFAULT_RIDE_WIDGET_CONFIG.longitude);
	setIfNeeded('tab', normalized.defaultTab, DEFAULT_RIDE_WIDGET_CONFIG.defaultTab);
	setIfNeeded('theme', normalized.theme, DEFAULT_RIDE_WIDGET_CONFIG.theme);
	setIfNeeded('density', normalized.density, DEFAULT_RIDE_WIDGET_CONFIG.density);
	setIfNeeded('height', normalized.iframeHeight, DEFAULT_RIDE_WIDGET_CONFIG.iframeHeight);
	setIfNeeded(
		'filters',
		normalized.showUserFilters ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.showUserFilters ? 1 : 0
	);
	setIfNeeded(
		'add',
		normalized.showAddButton ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.showAddButton ? 1 : 0
	);
	setIfNeeded(
		'prefixCity',
		normalized.prefixCity ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.prefixCity ? 1 : 0
	);
	setIfNeeded(
		'difficultyColors',
		normalized.difficultyColors ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.difficultyColors ? 1 : 0
	);
	setIfNeeded(
		'exclude',
		normalized.excludeRideSlugs.join(','),
		DEFAULT_RIDE_WIDGET_CONFIG.excludeRideSlugs.join(',')
	);

	return params;
}

function normalizeText(value) {
	return safeTrim(value).toLowerCase();
}

function parseAddressParts(address) {
	const parts = safeTrim(address)
		.split(',')
		.map((part) => safeTrim(part))
		.filter(Boolean);
	if (!parts.length) return { city: '', state: '' };
	const city = parts.length >= 2 ? parts[parts.length - 2] : '';
	const stateToken = parts[parts.length - 1];
	const state = safeTrim(stateToken.split(/\s+/)[0]).toUpperCase();
	return { city, state };
}

export function extractRideCity(ride) {
	const groupCity = safeTrim(ride?.group?.city);
	if (groupCity) return groupCity;
	return parseAddressParts(ride?.startLocationAddress).city;
}

export function extractRideState(ride) {
	const groupState = safeTrim(ride?.group?.state_region);
	if (groupState) return groupState;
	return parseAddressParts(ride?.startLocationAddress).state;
}

export function formatRideWidgetTitle(ride, config = DEFAULT_RIDE_WIDGET_CONFIG) {
	const title = safeTrim(ride?.title) || 'Ride';
	if (!config?.prefixCity) return title;
	const city = extractRideCity(ride);
	if (!city) return title;
	const lowerTitle = title.toLowerCase();
	if (lowerTitle.startsWith(`${city.toLowerCase()}:`)) return title;
	return `${city}: ${title}`;
}

function toRadians(value) {
	return (value * Math.PI) / 180;
}

export function calculateDistanceMiles(latitudeA, longitudeA, latitudeB, longitudeB) {
	const latA = toFiniteNumber(latitudeA);
	const lngA = toFiniteNumber(longitudeA);
	const latB = toFiniteNumber(latitudeB);
	const lngB = toFiniteNumber(longitudeB);
	if (latA === null || lngA === null || latB === null || lngB === null) return null;

	const earthRadiusMiles = 3958.7613;
	const dLat = toRadians(latB - latA);
	const dLng = toRadians(lngB - lngA);

	const a =
		Math.sin(dLat / 2) * Math.sin(dLat / 2) +
		Math.cos(toRadians(latA)) * Math.cos(toRadians(latB)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);

	const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	return earthRadiusMiles * c;
}

function matchesCity(ride, city) {
	if (!city) return true;
	return normalizeText(extractRideCity(ride)) === normalizeText(city);
}

function matchesState(ride, state) {
	if (!state) return true;
	return normalizeText(extractRideState(ride)) === normalizeText(state);
}

function matchesOrganization(ride, organizationSlug) {
	if (!organizationSlug) return true;
	return normalizeText(ride?.group?.slug) === normalizeText(organizationSlug);
}

function matchesExcludeList(ride, excludeRideSlugs) {
	if (!excludeRideSlugs.length) return true;
	return !excludeRideSlugs.includes(normalizeText(ride?.slug));
}

/**
 * @param {any} ride
 * @param {number | null} radiusMiles
 * @param {{ latitude: number, longitude: number } | null} center
 * @param {{ hasRadiusTarget?: boolean }} [options]
 */
function matchesRadius(ride, radiusMiles, center, { hasRadiusTarget = true } = {}) {
	if (!radiusMiles) return true;
	if (!center) return !hasRadiusTarget;
	const distance = calculateDistanceMiles(
		center.latitude,
		center.longitude,
		ride?.startLatitude ?? ride?.group?.latitude,
		ride?.startLongitude ?? ride?.group?.longitude
	);
	if (distance === null) return false;
	return distance <= radiusMiles;
}

function matchesLocation(ride, locationQuery) {
	const query = normalizeText(locationQuery);
	if (!query) return true;
	const tokens = query
		.replace(/[^a-z0-9]+/g, ' ')
		.split(/\s+/)
		.filter(Boolean);
	if (!tokens.length) return true;

	const haystack = [
		ride?.startLocationName,
		ride?.startLocationAddress,
		ride?.group?.name,
		ride?.group?.city,
		ride?.group?.state_region,
		ride?.group?.zip_code,
		extractRideCity(ride),
		extractRideState(ride)
	]
		.filter(Boolean)
		.join(' ')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ');

	return tokens.every((token) => haystack.includes(token));
}

/**
 * @param {any[]} rides
 * @param {Record<string, any>} config
 * @param {{ center?: { latitude: number, longitude: number, label?: string } | null }} [options]
 */
export function filterRidesForWidget(rides, config, { center = null } = {}) {
	const normalized = normalizeRideWidgetConfig(config);
	const effectiveCenter =
		center ??
		(normalized.latitude !== null && normalized.longitude !== null
			? { latitude: normalized.latitude, longitude: normalized.longitude }
			: null);
	const hasRadiusTarget = Boolean(
		effectiveCenter || normalized.near || normalized.location || normalized.city || normalized.state
	);
	const locationActsAsRadiusFallback = Boolean(
		normalized.radiusMiles && !normalized.near && normalized.location
	);

	return (rides ?? []).filter((ride) => {
		const matchesLegacyCityState =
			!normalized.location &&
			matchesCity(ride, normalized.city) &&
			matchesState(ride, normalized.state);

		return (
			matchesOrganization(ride, normalized.organizationSlug) &&
			(locationActsAsRadiusFallback ||
				matchesLocation(ride, normalized.location) ||
				matchesLegacyCityState) &&
			matchesExcludeList(ride, normalized.excludeRideSlugs) &&
			matchesRadius(ride, normalized.radiusMiles, effectiveCenter, { hasRadiusTarget })
		);
	});
}

/**
 * Aggregate active host organizations from published upcoming rides (`rideCount >= 1`).
 * @param {any[]} [rides]
 * @returns {{ slug: string, name: string, city: string, state: string, rideCount: number }[]}
 */
export function aggregateUpcomingRideOrganizations(rides = []) {
	/** @type {Map<string, { slug: string, name: string, city: string, state: string, rideCount: number }>} */
	const bySlug = new Map();
	for (const ride of Array.isArray(rides) ? rides : []) {
		const rawGroup = Array.isArray(ride?.group) ? ride.group[0] : ride?.group;
		const slug = safeTrim(rawGroup?.slug, MAX_ORGANIZATION_SLUG_LENGTH).toLowerCase();
		const name = safeTrim(rawGroup?.name);
		if (!slug || !name) continue;
		const existing = bySlug.get(slug);
		if (existing) {
			existing.rideCount += 1;
		} else {
			bySlug.set(slug, {
				slug,
				name,
				city: safeTrim(rawGroup?.city),
				state: safeTrim(rawGroup?.state_region || rawGroup?.state, 80),
				rideCount: 1
			});
		}
	}
	return Array.from(bySlug.values()).sort((a, b) => a.name.localeCompare(b.name));
}
