import { searchGeocode } from '#lib/server/geocoding.js';
import {
	buildRideWidgetSearchParams,
	decodeRideWidgetConfig,
	filterRidesForWidget,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '#lib/rides/widgetConfig.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_SCOPE_VALUES = new Set(['all', 'group_only', 'selected_groups']);

/**
 * @param {any} value
 */
function toFiniteNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/**
 * Resolves global coordinates for a widget's radius filter center.
 * @param {any} config
 * @param {any} fetch
 */
export async function _resolveRadiusCenter(config, fetch) {
	if (!config?.radiusMiles) return null;

	const lat = toFiniteNumber(config.latitude);
	const lng = toFiniteNumber(config.longitude);
	const centerQuery = String(config.near || config.location || '').trim();
	if (lat !== null && lng !== null) {
		return {
			latitude: lat,
			longitude: lng,
			label: centerQuery || `${lat.toFixed(4)}, ${lng.toFixed(4)}`
		};
	}

	if (!centerQuery) return null;
	let geocodeResults = await searchGeocode(centerQuery, {
		limit: 1,
		fetchImpl: fetch
	}).catch(() => []);
	if (!geocodeResults.length && /^\d{5}(?:-\d{4})?$/.test(centerQuery)) {
		geocodeResults = await searchGeocode(`${centerQuery}, USA`, {
			limit: 1,
			fetchImpl: fetch
		}).catch(() => []);
	}
	const first = geocodeResults?.[0];
	if (!first) return null;

	return {
		latitude: first.latitude,
		longitude: first.longitude,
		label: first.label
	};
}

export const load = async ({ url, fetch }) => {
	const hasWidParam = url.searchParams.has('wid');
	const legacyWidgetId = (url.searchParams.get('wid') || '').trim();
	const hasCompactParam = url.searchParams.has('c');
	const rawCompactToken = url.searchParams.get('c') || '';
	const decodedCompact = hasCompactParam
		? decodeRideWidgetConfig(rawCompactToken, { partial: true })
		: null;

	const queryOverrides = parseRideWidgetConfigFromSearchParams(url.searchParams, { partial: true });
	const config = normalizeRideWidgetConfig(queryOverrides);

	if (hasWidParam) {
		return {
			config,
			rides: [],
			center: null,
			widgetId: legacyWidgetId || null,
			totalRides: 0,
			notice: {
				kind: 'legacy_wid',
				title: 'Saved widget link retired',
				message:
					'Legacy ?wid= widget links are no longer available. Create a stateless embed URL in the Ride Widget Builder to restore your filtered ride calendar.',
				builderHref: '/ride/widget'
			}
		};
	}

	if (hasCompactParam && decodedCompact === null) {
		return {
			config,
			rides: [],
			center: null,
			widgetId: null,
			totalRides: 0,
			notice: {
				kind: 'invalid_config',
				title: 'Invalid widget configuration link',
				message:
					'This compact widget token could not be read or exceeds the 4 KB limit. Rebuild your embed URL in the Ride Widget Builder.',
				builderHref: '/ride/widget'
			}
		};
	}

	const ridesResponse = await fetch('/api/rides');
	const ridesPayload = await ridesResponse.json().catch(() => ({ data: [] }));
	const rides = Array.isArray(ridesPayload?.data) ? ridesPayload.data : [];

	/** @type {any} */
	const center = await _resolveRadiusCenter(config, fetch);
	/** @type {any} */
	let filteredRides = filterRidesForWidget(rides, config, { center });

	const hostScopeRaw = (url.searchParams.get('host_scope') || '').trim().toLowerCase();
	const hostScope = HOST_SCOPE_VALUES.has(hostScopeRaw) ? hostScopeRaw : 'all';
	const groupIds = (url.searchParams.get('group_ids') || '')
		.split(',')
		.map((value) => value.trim().toLowerCase())
		.filter((value) => UUID_RE.test(value));

	if (hostScope === 'selected_groups') {
		if (!groupIds.length) {
			filteredRides = [];
		} else {
			const allowed = new Set(groupIds);
			filteredRides = filteredRides.filter((/** @type {any} */ ride) =>
				allowed.has(
					String(ride?.group?.id || '')
						.trim()
						.toLowerCase()
				)
			);
		}
	}

	/** @type {{ kind: string, title: string, message: string, builderHref: string } | null} */
	let notice = null;
	if (config.radiusMiles && !center) {
		const compactBuilderQuery = buildRideWidgetSearchParams(config, { compact: true }).toString();
		const builderHref = compactBuilderQuery
			? `/ride/widget?${compactBuilderQuery}`
			: '/ride/widget';
		const radiusTarget = (config.near || config.location || '').trim();
		notice = {
			kind: 'unresolved_radius',
			title: 'Radius location could not be resolved',
			message: radiusTarget
				? `Unable to find coordinates for "${radiusTarget}" to filter rides within ${config.radiusMiles} miles. Update the radius center in the Ride Widget Builder.`
				: `A ${config.radiusMiles}-mile radius filter requires a city, postal code, or address center. Configure a radius center in the Ride Widget Builder.`,
			builderHref
		};
	}

	return {
		config,
		rides: filteredRides,
		center,
		widgetId: null,
		totalRides: rides.length,
		notice
	};
};
