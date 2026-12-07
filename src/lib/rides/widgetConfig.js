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
/** @internal */
export const MAX_COMPACT_WIDGET_CONFIG_BYTES = 12 * 1024;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

const DEFAULT_RIDE_WIDGET_CONFIG = Object.freeze({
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

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainRecord(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function safeTrim(value, maxLength = MAX_TEXT_LENGTH) {
	if (typeof value !== 'string') return '';
	return value.trim().slice(0, maxLength);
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

function isCompactBooleanValue(value) {
	if (typeof value === 'boolean') return true;
	if (typeof value === 'number') return value === 0 || value === 1;
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase();
		return ['1', 'true', 'yes', 'on', '0', 'false', 'no', 'off'].includes(normalized);
	}
	return false;
}

function isCompactSlugListValue(value) {
	return (
		typeof value === 'string' ||
		(Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
	);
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
	/** @type {unknown[]} */
	let rawEntries;
	if (Array.isArray(value)) {
		rawEntries = value;
	} else if (typeof value === 'string') {
		rawEntries = value.slice(0, MAX_EXCLUDED_RIDES * (MAX_EXCLUDED_SLUG_LENGTH + 1)).split(',');
	} else {
		return [];
	}

	/** @type {string[]} */
	const slugs = [];
	const seen = new Set();
	for (const entry of rawEntries) {
		if (typeof entry !== 'string') continue;
		const normalizedSlug = safeTrim(entry, MAX_EXCLUDED_SLUG_LENGTH).toLowerCase();
		if (!normalizedSlug || seen.has(normalizedSlug)) continue;
		seen.add(normalizedSlug);
		slugs.push(normalizedSlug);
		if (slugs.length >= MAX_EXCLUDED_RIDES) break;
	}
	return slugs;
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

/**
 * @param {any} [input]
 */
export function normalizeRideWidgetConfig(input = {}) {
	const source = isPlainRecord(input) ? input : {};
	const near = safeTrim(source.near);
	const latitude = normalizeLatLng(source.latitude, -90, 90);
	const longitude = normalizeLatLng(source.longitude, -180, 180);
	const hasCoordinates = latitude !== null && longitude !== null;
	const radius = toFiniteNumber(source.radiusMiles);
	const radiusMiles =
		radius === null || radius <= 0
			? near || hasCoordinates
				? DEFAULT_RIDE_WIDGET_RADIUS_MILES
				: null
			: clamp(Math.round(radius * 10) / 10, 1, 500);
	const explicitLocation = safeTrim(source.location);
	const locationFallback = [safeTrim(source.city), safeTrim(source.state)]
		.filter(Boolean)
		.join(' ');

	return {
		organizationSlug: safeTrim(source.organizationSlug, MAX_ORGANIZATION_SLUG_LENGTH).toLowerCase(),
		location: safeTrim(explicitLocation || locationFallback),
		city: safeTrim(source.city),
		state: safeTrim(source.state, 80),
		near,
		radiusMiles,
		latitude: hasCoordinates ? latitude : null,
		longitude: hasCoordinates ? longitude : null,
		defaultTab: normalizeChoice(safeTrim(source.defaultTab).toLowerCase(), VIEW_OPTIONS, 'list'),
		theme: normalizeChoice(safeTrim(source.theme).toLowerCase(), THEME_OPTIONS, 'auto'),
		density: normalizeChoice(
			safeTrim(source.density).toLowerCase(),
			DENSITY_OPTIONS,
			'comfortable'
		),
		iframeHeight: normalizeIframeHeight(source.iframeHeight),
		showUserFilters: normalizeBoolean(
			source.showUserFilters,
			DEFAULT_RIDE_WIDGET_CONFIG.showUserFilters
		),
		showAddButton: normalizeBoolean(source.showAddButton, DEFAULT_RIDE_WIDGET_CONFIG.showAddButton),
		prefixCity: normalizeBoolean(source.prefixCity, DEFAULT_RIDE_WIDGET_CONFIG.prefixCity),
		difficultyColors: normalizeBoolean(
			source.difficultyColors,
			DEFAULT_RIDE_WIDGET_CONFIG.difficultyColors
		),
		excludeRideSlugs: normalizeSlugList(source.excludeRideSlugs)
	};
}

/**
 * @param {string} text
 */
function encodeBase64Url(text) {
	const bytes = new TextEncoder().encode(text);
	if (bytes.byteLength > MAX_COMPACT_WIDGET_CONFIG_BYTES) {
		throw new RangeError(
			`Compact ride widget payload (${bytes.byteLength} bytes) exceeds maximum of ${MAX_COMPACT_WIDGET_CONFIG_BYTES} bytes.`
		);
	}
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
	if (encoded.length > MAX_COMPACT_WIDGET_CONFIG_BYTES) {
		throw new RangeError(
			`Compact ride widget token (${encoded.length} characters) exceeds maximum of ${MAX_COMPACT_WIDGET_CONFIG_BYTES} characters.`
		);
	}
	return encoded;
}

/**
 * @param {any} token
 * @returns {string | null}
 */
function decodeBase64UrlToText(token) {
	if (typeof token !== 'string') return null;
	const trimmed = token.trim();
	if (!trimmed) return null;
	if (trimmed.length > MAX_COMPACT_WIDGET_CONFIG_BYTES) return null;
	if (!BASE64URL_RE.test(trimmed)) return null;

	const unpadded = trimmed.replace(/=+$/g, '');
	if (!unpadded || unpadded.length % 4 === 1) return null;
	const padded =
		unpadded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (unpadded.length % 4)) % 4);

	try {
		const binary = atob(padded);
		if (binary.length > MAX_COMPACT_WIDGET_CONFIG_BYTES) return null;
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) {
			bytes[index] = binary.charCodeAt(index);
		}
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

/**
 * Encodes a widget configuration into a compact base64url `?c=` token (coordinated with #170).
 * Throws `RangeError` if the encoded token exceeds `MAX_COMPACT_WIDGET_CONFIG_BYTES`.
 * @internal
 * @param {any} config
 * @param {{ includeDefaults?: boolean }} [options]
 */
export function encodeRideWidgetConfig(config, { includeDefaults = false } = {}) {
	const normalized = normalizeRideWidgetConfig(config);
	/** @type {Record<string, any>} */
	const payload = {};

	/**
	 * @param {string} key
	 * @param {any} value
	 * @param {any} defaultValue
	 */
	const setIfNeeded = (key, value, defaultValue) => {
		if (!includeDefaults && !shouldWriteValue(value, defaultValue)) return;
		if (value === null || value === undefined || value === '') return;
		if (Array.isArray(value) && value.length === 0 && !includeDefaults) return;
		payload[key] = value;
	};

	setIfNeeded('o', normalized.organizationSlug, DEFAULT_RIDE_WIDGET_CONFIG.organizationSlug);
	setIfNeeded('l', normalized.location, DEFAULT_RIDE_WIDGET_CONFIG.location);
	setIfNeeded('ci', normalized.city, DEFAULT_RIDE_WIDGET_CONFIG.city);
	setIfNeeded('st', normalized.state, DEFAULT_RIDE_WIDGET_CONFIG.state);
	setIfNeeded('n', normalized.near, DEFAULT_RIDE_WIDGET_CONFIG.near);
	setIfNeeded('r', normalized.radiusMiles, DEFAULT_RIDE_WIDGET_CONFIG.radiusMiles);
	setIfNeeded('la', normalized.latitude, DEFAULT_RIDE_WIDGET_CONFIG.latitude);
	setIfNeeded('ln', normalized.longitude, DEFAULT_RIDE_WIDGET_CONFIG.longitude);
	setIfNeeded('t', normalized.defaultTab, DEFAULT_RIDE_WIDGET_CONFIG.defaultTab);
	setIfNeeded('th', normalized.theme, DEFAULT_RIDE_WIDGET_CONFIG.theme);
	setIfNeeded('d', normalized.density, DEFAULT_RIDE_WIDGET_CONFIG.density);
	setIfNeeded('h', normalized.iframeHeight, DEFAULT_RIDE_WIDGET_CONFIG.iframeHeight);
	setIfNeeded(
		'f',
		normalized.showUserFilters ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.showUserFilters ? 1 : 0
	);
	setIfNeeded(
		'a',
		normalized.showAddButton ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.showAddButton ? 1 : 0
	);
	setIfNeeded('p', normalized.prefixCity ? 1 : 0, DEFAULT_RIDE_WIDGET_CONFIG.prefixCity ? 1 : 0);
	setIfNeeded(
		'dc',
		normalized.difficultyColors ? 1 : 0,
		DEFAULT_RIDE_WIDGET_CONFIG.difficultyColors ? 1 : 0
	);
	setIfNeeded('x', normalized.excludeRideSlugs, DEFAULT_RIDE_WIDGET_CONFIG.excludeRideSlugs);

	return encodeBase64Url(JSON.stringify(payload));
}

/**
 * Decodes a compact `?c=` widget token. Rejects malformed, type-invalid, or >12 KB tokens by returning `null`.
 * @param {any} token
 * @param {{ partial?: boolean }} [options]
 * @returns {Record<string, any> | null}
 */
export function decodeRideWidgetConfig(token, { partial = false } = {}) {
	const jsonText = decodeBase64UrlToText(token);
	if (!jsonText) return null;

	/** @type {any} */
	let raw = null;
	try {
		raw = JSON.parse(jsonText);
	} catch {
		return null;
	}
	if (!isPlainRecord(raw)) return null;

	/** @type {Record<string, any>} */
	const parsed = {};
	let hasInvalidFieldType = false;
	const isString = (/** @type {unknown} */ value) => typeof value === 'string';
	const isNullableNumber = (/** @type {unknown} */ value) =>
		value === null || toFiniteNumber(value) !== null;
	const isNumber = (/** @type {unknown} */ value) => toFiniteNumber(value) !== null;

	const pick = (
		/** @type {string[]} */ keys,
		/** @type {(value: unknown) => boolean} */ validate
	) => {
		let matched = false;
		/** @type {any} */
		let matchedValue = undefined;
		for (const key of keys) {
			if (Object.prototype.hasOwnProperty.call(raw, key)) {
				const candidate = raw[key];
				if (!validate(candidate)) {
					hasInvalidFieldType = true;
					return { found: false, value: undefined };
				}
				if (!matched) {
					matched = true;
					matchedValue = candidate;
				}
			}
		}
		return { found: matched, value: matchedValue };
	};

	const org = pick(['o', 'organizationSlug', 'org'], isString);
	if (org.found) parsed.organizationSlug = org.value;
	const loc = pick(['l', 'location', 'loc'], isString);
	if (loc.found) parsed.location = loc.value;
	const city = pick(['ci', 'city'], isString);
	if (city.found) parsed.city = city.value;
	const state = pick(['st', 'state'], isString);
	if (state.found) parsed.state = state.value;
	const near = pick(['n', 'near'], isString);
	if (near.found) parsed.near = near.value;
	const radius = pick(['r', 'radiusMiles', 'radius'], isNullableNumber);
	if (radius.found) parsed.radiusMiles = radius.value;
	const lat = pick(['la', 'latitude', 'lat'], isNullableNumber);
	if (lat.found) parsed.latitude = lat.value;
	const lng = pick(['ln', 'longitude', 'lng'], isNullableNumber);
	if (lng.found) parsed.longitude = lng.value;
	const tab = pick(['t', 'defaultTab', 'tab'], isString);
	if (tab.found) parsed.defaultTab = tab.value;
	const theme = pick(['th', 'theme'], isString);
	if (theme.found) parsed.theme = theme.value;
	const density = pick(['d', 'density'], isString);
	if (density.found) parsed.density = density.value;
	const height = pick(['h', 'iframeHeight', 'height'], isNumber);
	if (height.found) parsed.iframeHeight = height.value;
	const filters = pick(['f', 'showUserFilters', 'filters'], isCompactBooleanValue);
	if (filters.found) parsed.showUserFilters = filters.value;
	const add = pick(['a', 'showAddButton', 'add'], isCompactBooleanValue);
	if (add.found) parsed.showAddButton = add.value;
	const prefixCity = pick(['p', 'prefixCity'], isCompactBooleanValue);
	if (prefixCity.found) parsed.prefixCity = prefixCity.value;
	const difficultyColors = pick(['dc', 'difficultyColors'], isCompactBooleanValue);
	if (difficultyColors.found) parsed.difficultyColors = difficultyColors.value;
	const exclude = pick(['x', 'excludeRideSlugs', 'exclude'], isCompactSlugListValue);
	if (exclude.found) parsed.excludeRideSlugs = exclude.value;

	if (hasInvalidFieldType) return null;

	if (partial) return parsed;
	return normalizeRideWidgetConfig(parsed);
}

/**
 * @param {{ has: (key: string) => boolean, get: (key: string) => string | null }} searchParams
 * @param {{ partial?: boolean }} [options]
 * @returns {Record<string, any>}
 */
export function parseRideWidgetConfigFromSearchParams(searchParams, { partial = false } = {}) {
	if (
		!searchParams ||
		typeof searchParams.has !== 'function' ||
		typeof searchParams.get !== 'function'
	) {
		return partial ? {} : normalizeRideWidgetConfig({});
	}

	/** @type {Record<string, any>} */
	const parsed = {};
	const has = (/** @type {string} */ key) => Boolean(searchParams.has(key));
	const read = (/** @type {string} */ key) => {
		const value = searchParams.get(key);
		return typeof value === 'string' ? value : null;
	};

	const decodedCompact = has('c') ? decodeRideWidgetConfig(read('c'), { partial: true }) : null;
	if (decodedCompact) {
		Object.assign(parsed, decodedCompact);
	}

	if (has('org')) parsed.organizationSlug = read('org');
	if (has('location')) parsed.location = read('location');
	if (has('loc')) parsed.location = read('loc');
	if (has('city')) parsed.city = read('city');
	if (has('state')) parsed.state = read('state');
	if (has('near')) parsed.near = read('near');
	if (has('radius')) parsed.radiusMiles = read('radius');
	if (
		decodedCompact &&
		!has('lat') &&
		!has('lng') &&
		((has('near') && safeTrim(read('near')) !== safeTrim(decodedCompact.near)) ||
			(!has('near') &&
				!safeTrim(decodedCompact.near) &&
				(has('location') || has('loc')) &&
				safeTrim(has('loc') ? read('loc') : read('location')) !==
					safeTrim(decodedCompact.location)))
	) {
		parsed.latitude = null;
		parsed.longitude = null;
	}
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

/**
 * @param {any} value
 * @param {any} defaultValue
 */
function shouldWriteValue(value, defaultValue) {
	if (Array.isArray(value) && Array.isArray(defaultValue)) {
		return value.join(',') !== defaultValue.join(',');
	}
	return value !== defaultValue;
}

/**
 * @param {any} normalized
 */
function hasNonDefaultRideWidgetValues(normalized) {
	for (const [key, defaultValue] of Object.entries(DEFAULT_RIDE_WIDGET_CONFIG)) {
		if (shouldWriteValue(normalized[key], defaultValue)) return true;
	}
	return false;
}

/**
 * @param {any} config
 * @param {{ includeDefaults?: boolean, compact?: boolean }} [options]
 */
export function buildRideWidgetSearchParams(
	config,
	{ includeDefaults = false, compact = false } = {}
) {
	const normalized = normalizeRideWidgetConfig(config);
	const params = new URLSearchParams();

	if (compact) {
		if (includeDefaults || hasNonDefaultRideWidgetValues(normalized)) {
			params.set('c', encodeRideWidgetConfig(normalized, { includeDefaults }));
		}
		return params;
	}

	/**
	 * @param {string} key
	 * @param {any} value
	 * @param {any} defaultValue
	 */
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

const US_STATE_CODES = new Set([
	'AL',
	'AK',
	'AZ',
	'AR',
	'CA',
	'CO',
	'CT',
	'DE',
	'FL',
	'GA',
	'HI',
	'ID',
	'IL',
	'IN',
	'IA',
	'KS',
	'KY',
	'LA',
	'ME',
	'MD',
	'MA',
	'MI',
	'MN',
	'MS',
	'MO',
	'MT',
	'NE',
	'NV',
	'NH',
	'NJ',
	'NM',
	'NY',
	'NC',
	'ND',
	'OH',
	'OK',
	'OR',
	'PA',
	'RI',
	'SC',
	'SD',
	'TN',
	'TX',
	'UT',
	'VT',
	'VA',
	'WA',
	'WV',
	'WI',
	'WY',
	'DC',
	'PR',
	'VI',
	'GU'
]);

const CA_PROVINCE_CODES = new Set([
	'AB',
	'BC',
	'MB',
	'NB',
	'NL',
	'NS',
	'NT',
	'NU',
	'ON',
	'PE',
	'QC',
	'SK',
	'YT'
]);

const AU_STATE_CODES = new Set(['ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA']);

const COUNTRY_NAME_TO_CODE = new Map([
	['united states', 'US'],
	['united states of america', 'US'],
	['usa', 'US'],
	['u.s.a.', 'US'],
	['u.s.', 'US'],
	['canada', 'CA'],
	['united kingdom', 'GB'],
	['uk', 'GB'],
	['great britain', 'GB'],
	['australia', 'AU'],
	['mexico', 'MX'],
	['spain', 'ES'],
	['españa', 'ES'],
	['italy', 'IT'],
	['italia', 'IT'],
	['france', 'FR'],
	['germany', 'DE'],
	['india', 'IN'],
	['indonesia', 'ID'],
	['oman', 'OM'],
	['thailand', 'TH'],
	['new zealand', 'NZ'],
	['ireland', 'IE'],
	['portugal', 'PT'],
	['netherlands', 'NL'],
	['belgium', 'BE'],
	['switzerland', 'CH'],
	['japan', 'JP'],
	['brazil', 'BR']
]);

const INTERNATIONAL_REGIONS = new Set([
	'kerala',
	'karnataka',
	'maharashtra',
	'tamil nadu',
	'telangana',
	'rajasthan',
	'gujarat',
	'goa',
	'west bengal',
	'uttar pradesh',
	'andalusia',
	'catalonia',
	'galicia',
	'valencia',
	'tuscany',
	'lombardy',
	'bavaria',
	'jalisco',
	'oaxaca',
	'baja california',
	'england',
	'scotland',
	'wales'
]);

function extractCityFromStreetAndCity(segment) {
	const trimmed = safeTrim(segment);
	if (!/^\d+\s+/.test(trimmed)) return trimmed;
	const match =
		/\b(?:st|street|ave|avenue|rd|road|dr|drive|blvd|boulevard|ln|lane|way|ct|court|pkwy|parkway|pl|place|cir|circle|trl|trail|hwy|highway)\.?\s+([A-Za-z][A-Za-z\s.'-]+)$/i.exec(
			trimmed
		);
	return match ? safeTrim(match[1]) : trimmed;
}

function parseSubdivisionToken(segment) {
	const trimmed = safeTrim(segment);
	if (!trimmed) return null;

	const usMatch = /^([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/.exec(trimmed);
	if (usMatch && US_STATE_CODES.has(usMatch[1].toUpperCase())) {
		return { code: usMatch[1].toUpperCase(), country: 'US' };
	}

	const caMatch = /^([A-Za-z]{2})(?:\s+[A-Za-z]\d[A-Za-z](?:\s?\d[A-Za-z]\d)?)?$/.exec(trimmed);
	if (caMatch && CA_PROVINCE_CODES.has(caMatch[1].toUpperCase())) {
		return { code: caMatch[1].toUpperCase(), country: 'CA' };
	}

	const auMatch = /^([A-Za-z]{2,3})(?:\s+\d{4})?$/.exec(trimmed);
	if (auMatch && AU_STATE_CODES.has(auMatch[1].toUpperCase())) {
		return { code: auMatch[1].toUpperCase(), country: 'AU' };
	}

	return null;
}

function collapseConsecutiveDuplicates(parts) {
	const result = [];
	for (const part of parts) {
		const prev = result[result.length - 1];
		if (prev && prev.toLowerCase() === part.toLowerCase()) continue;
		result.push(part);
	}
	return result;
}

export function parseAddressParts(address) {
	const rawParts = safeTrim(address)
		.split(',')
		.map((part) => safeTrim(part))
		.filter(Boolean);
	if (!rawParts.length || /^online\b/i.test(rawParts[0])) {
		return { city: '', state: '' };
	}

	const parts = collapseConsecutiveDuplicates(rawParts);
	if (parts.length === 1) {
		return { city: '', state: '' };
	}

	if (parts.length === 2) {
		const first = parts[0];
		const second = parts[1];
		const sub = parseSubdivisionToken(second);
		if (sub) {
			return { city: extractCityFromStreetAndCity(first), state: sub.code };
		}
		const mappedCountry = COUNTRY_NAME_TO_CODE.get(second.toLowerCase());
		if (mappedCountry) {
			return { city: first, state: mappedCountry };
		}
		if (/^[A-Za-z]{2}$/.test(second)) {
			return { city: first, state: second.toUpperCase() };
		}
		const strippedPostal = safeTrim(second.replace(/\b\d{4,6}(?:-\d{4})?\b/g, ''));
		return {
			city: extractCityFromStreetAndCity(first),
			state: strippedPostal.length <= 3 ? strippedPostal.toUpperCase() : strippedPostal
		};
	}

	const working = [...parts];
	const last = working[working.length - 1];
	let countryCode = COUNTRY_NAME_TO_CODE.get(last.toLowerCase()) || '';
	if (countryCode) {
		working.pop();
	} else if (/^[A-Za-z]{2}$/.test(last)) {
		countryCode = last.toUpperCase();
		working.pop();
	}

	if (countryCode) {
		if (!working.length) return { city: '', state: countryCode };
		if (countryCode === 'US' || countryCode === 'CA' || countryCode === 'AU') {
			const tail = working[working.length - 1];
			const sub = parseSubdivisionToken(tail);
			const state =
				sub?.code ||
				safeTrim(tail.replace(/\b\d{4,6}(?:-\d{4})?\b/g, '')).toUpperCase() ||
				countryCode;
			const city =
				working.length >= 2 ? extractCityFromStreetAndCity(working[working.length - 2]) : '';
			return { city, state };
		}

		let idx = working.length - 1;
		while (idx > 0) {
			const candidate = working[idx];
			const candidateCountry = COUNTRY_NAME_TO_CODE.get(candidate.toLowerCase());
			if (
				candidateCountry === countryCode ||
				(/^[A-Za-z0-9]{1,3}$/.test(candidate) && /\d/.test(candidate))
			) {
				idx -= 1;
				continue;
			}
			break;
		}

		const tail = working[idx];
		if (idx >= 1) {
			const prev = working[idx - 1];
			if (/^[A-Za-z]{2,3}$/.test(tail) && tail === tail.toUpperCase()) {
				return { city: prev, state: countryCode };
			}
			if (
				INTERNATIONAL_REGIONS.has(tail.toLowerCase()) &&
				!COUNTRY_NAME_TO_CODE.has(prev.toLowerCase()) &&
				prev.toLowerCase() !== tail.toLowerCase()
			) {
				return { city: prev, state: tail };
			}
		}

		return { city: tail, state: countryCode };
	}

	const tail = working[working.length - 1];
	const prev = working[working.length - 2];
	const sub = parseSubdivisionToken(tail);
	if (sub) {
		return { city: extractCityFromStreetAndCity(prev), state: sub.code };
	}
	const strippedState = safeTrim(tail.replace(/\b\d{4,6}(?:-\d{4})?\b/g, ''));
	return {
		city: extractCityFromStreetAndCity(prev),
		state: strippedState.length <= 3 ? strippedState.toUpperCase() : strippedState
	};
}

export function extractRideCity(ride) {
	const groupCity = safeTrim(ride?.group?.city);
	if (groupCity) return groupCity;
	return parseAddressParts(ride?.startLocationAddress ?? ride?.start_location_address).city;
}

export function extractRideState(ride) {
	const groupState = safeTrim(ride?.group?.state_region);
	if (groupState) return groupState;
	return parseAddressParts(ride?.startLocationAddress ?? ride?.start_location_address).state;
}

function extractRideVenueName(ride) {
	const rawName = safeTrim(ride?.startLocationName ?? ride?.start_location_name);
	if (rawName && rawName.toLowerCase() !== 'meetup event') {
		return rawName;
	}
	const rawAddress = safeTrim(ride?.startLocationAddress ?? ride?.start_location_address);
	if (!rawAddress) return '';
	if (/^online\b/i.test(rawAddress)) return 'Online event';
	const firstSegment = rawAddress
		.split(',')
		.map((part) => safeTrim(part))
		.find(Boolean);
	return firstSegment || '';
}

export function formatRideCardLocation(ride) {
	const venue = extractRideVenueName(ride);
	const city = extractRideCity(ride);
	const state = extractRideState(ride);
	const cityState = [city, state].filter(Boolean).join(', ');

	if (!venue) return cityState || 'Location coming soon';
	if (!cityState) return venue;

	const venueLower = venue.toLowerCase();
	const cityLower = city.toLowerCase();
	const cityStateLower = cityState.toLowerCase();
	if (venueLower === cityLower || venueLower === cityStateLower) {
		return cityState;
	}
	if (venueLower.includes(cityStateLower)) {
		return venue;
	}
	return `${venue} · ${cityState}`;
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

function calculateDistanceMiles(latitudeA, longitudeA, latitudeB, longitudeB) {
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

const GENERIC_SOCIAL_HOSTS = new Set([
	'facebook.com',
	'm.facebook.com',
	'instagram.com',
	'meetup.com',
	'strava.com',
	'x.com',
	'twitter.com',
	'youtube.com',
	'tiktok.com',
	'linkedin.com',
	'eventbrite.com',
	'bikereg.com',
	'ridewithgps.com',
	'linktr.ee',
	'discord.gg',
	'discord.com'
]);

const RESERVED_SOCIAL_LINK_KEYS = new Set(['cover_photo_alt', 'instagram_posts']);

/**
 * Normalize an organization or external group URL for club attribution matching.
 * Strips protocol, `www.`, query params, hash fragments, and trailing slashes.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizeOrganizationAttributionUrl(rawUrl) {
	const raw = safeTrim(rawUrl);
	if (!raw || !/^https?:\/\//i.test(raw)) return '';
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
		const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
		if (!host) return '';
		const pathname = parsed.pathname.replace(/\/+$/g, '').toLowerCase();
		if (GENERIC_SOCIAL_HOSTS.has(host) && (!pathname || pathname === '/')) {
			return '';
		}
		return pathname ? `${host}${pathname}` : host;
	} catch {
		return '';
	}
}

/**
 * Normalize an organization or external organizer name for case- and whitespace-insensitive matching.
 * @param {unknown} rawName
 * @returns {string}
 */
function normalizeOrganizationAttributionName(rawName) {
	return safeTrim(rawName).toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Normalize a state or subdivision string to a canonical uppercase code when recognized.
 * @param {unknown} rawState
 * @returns {string}
 */
function normalizeAttributionStateCode(rawState) {
	const cleaned = safeTrim(rawState, 80);
	if (!cleaned) return '';
	const sub = parseSubdivisionToken(cleaned);
	if (sub?.code) return sub.code.toUpperCase();
	return cleaned.toUpperCase();
}

/**
 * Extract normalized candidate URLs from a published organization record.
 * @param {any} org
 * @returns {string[]}
 */
function extractOrganizationAttributionUrls(org) {
	if (!org || typeof org !== 'object') return [];
	/** @type {Set<string>} */
	const urls = new Set();
	const addUrl = (/** @type {unknown} */ candidate) => {
		const normalized = normalizeOrganizationAttributionUrl(candidate);
		if (normalized) urls.add(normalized);
	};

	addUrl(org.websiteUrl ?? org.website_url);

	const rawSocialLinks = org.socialLinks ?? org.social_links;
	if (rawSocialLinks && typeof rawSocialLinks === 'object' && !Array.isArray(rawSocialLinks)) {
		for (const [key, value] of Object.entries(rawSocialLinks)) {
			if (RESERVED_SOCIAL_LINK_KEYS.has(key)) continue;
			if (typeof value === 'string') {
				addUrl(value);
			}
		}
	}

	return Array.from(urls);
}

/**
 * Extract the ride's external group URL from normalized or nested ride fields.
 * @param {any} ride
 * @returns {string}
 */
function extractRideExternalGroupUrl(ride) {
	return normalizeOrganizationAttributionUrl(
		ride?.externalGroupUrl ??
			ride?.external_group_url ??
			ride?.rideDetails?.external_group_url ??
			ride?.rideDetails?.externalGroupUrl
	);
}

/**
 * Extract the ride's external organizer name from normalized or nested ride fields.
 * @param {any} ride
 * @returns {string}
 */
function extractRideExternalOrganizerName(ride) {
	return normalizeOrganizationAttributionName(
		ride?.externalOrganizerName ??
			ride?.external_organizer_name ??
			ride?.rideDetails?.external_organizer_name ??
			ride?.rideDetails?.externalOrganizerName
	);
}

/**
 * Build a lookup index mapping normalized group URLs and club names to published organizations
 * for attributing unclaimed rides (`hostGroupId == null`).
 * @param {any[] | null | undefined} organizations
 * @returns {{
 *   byUrl: Map<string, Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }>>,
 *   byName: Map<string, Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }>>
 * } | null}
 */
export function buildOrganizationAttributionIndex(organizations) {
	if (!Array.isArray(organizations) || organizations.length === 0) return null;

	/** @type {Map<string, Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }>>} */
	const byUrl = new Map();
	/** @type {Map<string, Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }>>} */
	const byName = new Map();
	/** @type {Set<string>} */
	const seenSlugs = new Set();

	for (const org of organizations) {
		const slug = safeTrim(org?.slug, MAX_ORGANIZATION_SLUG_LENGTH).toLowerCase();
		const name = safeTrim(org?.name);
		if (!slug || !name || seenSlugs.has(slug)) continue;
		seenSlugs.add(slug);

		const state = safeTrim(org?.state_region || org?.state, 80);
		const urlList = extractOrganizationAttributionUrls(org);
		const entry = {
			slug,
			name,
			city: safeTrim(org?.city),
			state,
			stateCode: normalizeAttributionStateCode(state),
			urls: new Set(urlList)
		};

		for (const normalizedUrl of urlList) {
			const existing = byUrl.get(normalizedUrl);
			if (existing) existing.push(entry);
			else byUrl.set(normalizedUrl, [entry]);
		}

		const normalizedName = normalizeOrganizationAttributionName(name);
		if (normalizedName) {
			const existing = byName.get(normalizedName);
			if (existing) existing.push(entry);
			else byName.set(normalizedName, [entry]);
		}
	}

	if (byUrl.size === 0 && byName.size === 0) return null;
	return { byUrl, byName };
}

/**
 * Resolve a unique candidate organization, disambiguating duplicates with normalized group URL
 * or state code before assigning a club slug.
 * @param {Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }> | undefined} candidates
 * @param {string} rideGroupUrl
 * @param {string} rideStateCode
 */
function pickDisambiguatedOrganization(candidates, rideGroupUrl, rideStateCode) {
	if (!Array.isArray(candidates) || candidates.length === 0) return null;
	if (candidates.length === 1) return candidates[0];

	if (rideGroupUrl) {
		const urlMatches = candidates.filter((candidate) => candidate.urls.has(rideGroupUrl));
		if (urlMatches.length === 1) return urlMatches[0];
	}

	if (rideStateCode) {
		const stateMatches = candidates.filter(
			(candidate) => candidate.stateCode && candidate.stateCode === rideStateCode
		);
		if (stateMatches.length === 1) return stateMatches[0];
	}

	return null;
}

/**
 * Resolve the attributed organization for a ride. Claimed rides use `ride.group` directly;
 * unclaimed rides (`hostGroupId` null and no `group.slug`) are matched against the club
 * attribution index via normalized `externalGroupUrl` and `externalOrganizerName`.
 * @param {any} ride
 * @param {{
 *   byUrl: Map<string, Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }>>,
 *   byName: Map<string, Array<{ slug: string, name: string, city: string, state: string, stateCode: string, urls: Set<string> }>>
 * } | null} [attributionIndex=null]
 * @returns {{ slug: string, name: string, city: string, state: string } | null}
 */
export function resolveRideOrganization(ride, attributionIndex = null) {
	const rawGroup = Array.isArray(ride?.group) ? ride.group[0] : ride?.group;
	const directSlug = safeTrim(rawGroup?.slug, MAX_ORGANIZATION_SLUG_LENGTH).toLowerCase();
	if (directSlug) {
		return {
			slug: directSlug,
			name: safeTrim(rawGroup?.name),
			city: safeTrim(rawGroup?.city),
			state: safeTrim(rawGroup?.state_region || rawGroup?.state, 80)
		};
	}

	if (!attributionIndex || ride?.hostGroupId || ride?.host_group_id) {
		return null;
	}

	const rideGroupUrl = extractRideExternalGroupUrl(ride);
	const rideStateCode = normalizeAttributionStateCode(extractRideState(ride));

	if (rideGroupUrl) {
		const matchedByUrl = pickDisambiguatedOrganization(
			attributionIndex.byUrl.get(rideGroupUrl),
			rideGroupUrl,
			rideStateCode
		);
		if (matchedByUrl) {
			return {
				slug: matchedByUrl.slug,
				name: matchedByUrl.name,
				city: matchedByUrl.city,
				state: matchedByUrl.state
			};
		}
	}

	const rideOrganizerName = extractRideExternalOrganizerName(ride);
	if (rideOrganizerName) {
		const matchedByName = pickDisambiguatedOrganization(
			attributionIndex.byName.get(rideOrganizerName),
			rideGroupUrl,
			rideStateCode
		);
		if (matchedByName) {
			return {
				slug: matchedByName.slug,
				name: matchedByName.name,
				city: matchedByName.city,
				state: matchedByName.state
			};
		}
	}

	return null;
}

/**
 * @param {any} ride
 * @param {string} organizationSlug
 * @param {ReturnType<typeof buildOrganizationAttributionIndex>} [attributionIndex=null]
 */
function matchesOrganization(ride, organizationSlug, attributionIndex = null) {
	if (!organizationSlug) return true;
	const targetSlug = normalizeText(organizationSlug);
	const rawGroup = Array.isArray(ride?.group) ? ride.group[0] : ride?.group;
	if (normalizeText(rawGroup?.slug) === targetSlug) return true;
	if (!attributionIndex) return false;
	const attributed = resolveRideOrganization(ride, attributionIndex);
	return normalizeText(attributed?.slug) === targetSlug;
}

function matchesExcludeList(ride, excludeRideSlugs) {
	if (!excludeRideSlugs.length) return true;
	return !excludeRideSlugs.includes(normalizeText(ride?.slug));
}

/**
 * @internal
 * @param {any} ride
 * @param {number | null} radiusMiles
 * @param {{ latitude: number, longitude: number } | null} center
 */
export function matchesRadius(ride, radiusMiles, center) {
	if (!radiusMiles) return true;
	if (!center) return false;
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
		.filter(
			(part) =>
				(typeof part === 'string' && part.length > 0) ||
				(typeof part === 'number' && Number.isFinite(part))
		)
		.join(' ')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ');

	return tokens.every((token) => haystack.includes(token));
}

/**
 * @param {any[]} rides
 * @param {Record<string, any>} config
 * @param {{
 *   center?: { latitude: number, longitude: number, label?: string } | null,
 *   organizations?: any[] | null,
 *   organizationAttribution?: ReturnType<typeof buildOrganizationAttributionIndex>
 * }} [options]
 */
export function filterRidesForWidget(
	rides,
	config,
	{ center = null, organizations = null, organizationAttribution = null } = {}
) {
	const normalized = normalizeRideWidgetConfig(config);
	const attributionIndex =
		organizationAttribution ??
		(normalized.organizationSlug && Array.isArray(organizations)
			? buildOrganizationAttributionIndex(organizations)
			: null);
	const effectiveCenter =
		center ??
		(normalized.latitude !== null && normalized.longitude !== null
			? { latitude: normalized.latitude, longitude: normalized.longitude }
			: null);
	const locationActsAsRadiusFallback = Boolean(
		normalized.radiusMiles && !normalized.near && normalized.location
	);

	return (rides ?? []).filter((ride) => {
		const matchesLegacyCityState =
			!normalized.location &&
			matchesCity(ride, normalized.city) &&
			matchesState(ride, normalized.state);

		return (
			matchesOrganization(ride, normalized.organizationSlug, attributionIndex) &&
			(locationActsAsRadiusFallback ||
				matchesLocation(ride, normalized.location) ||
				matchesLegacyCityState) &&
			matchesExcludeList(ride, normalized.excludeRideSlugs) &&
			matchesRadius(ride, normalized.radiusMiles, effectiveCenter)
		);
	});
}

/**
 * Aggregate active host organizations from published upcoming rides (`rideCount >= 1`).
 * @param {any[]} [rides]
 * @param {{
 *   organizations?: any[] | null,
 *   organizationAttribution?: ReturnType<typeof buildOrganizationAttributionIndex>
 * }} [options]
 * @returns {{ slug: string, name: string, city: string, state: string, rideCount: number }[]}
 */
export function aggregateUpcomingRideOrganizations(
	rides = [],
	{ organizations = null, organizationAttribution = null } = {}
) {
	const attributionIndex =
		organizationAttribution ??
		(Array.isArray(organizations) ? buildOrganizationAttributionIndex(organizations) : null);
	/** @type {Map<string, { slug: string, name: string, city: string, state: string, rideCount: number }>} */
	const bySlug = new Map();
	for (const ride of Array.isArray(rides) ? rides : []) {
		const resolved = resolveRideOrganization(ride, attributionIndex);
		if (!resolved?.slug || !resolved?.name) continue;
		const existing = bySlug.get(resolved.slug);
		if (existing) {
			existing.rideCount += 1;
		} else {
			bySlug.set(resolved.slug, {
				slug: resolved.slug,
				name: resolved.name,
				city: resolved.city,
				state: resolved.state,
				rideCount: 1
			});
		}
	}
	return Array.from(bySlug.values()).sort(
		(a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug)
	);
}
