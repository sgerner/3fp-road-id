import { resolveFlagshipPublicHostGroup } from '#lib/microsites/threeFeetPlease.js';
import { VOLUNTEER_EVENT_COLUMNS, normalizeVolunteerEvents } from '#lib/volunteer/event-utils.js';
import { loadOpportunities } from '#lib/volunteer/loadOpportunities.js';

const HOST_GROUP_COLUMNS = Object.freeze([
	'id',
	'slug',
	'name',
	'city',
	'state_region',
	'country',
	'logo_url',
	'latitude',
	'longitude'
]);

/**
 * @param {Record<string, any>} row
 */
function projectHostGroup(row) {
	return {
		id: row.id,
		slug: row.slug,
		name: row.name,
		city: row.city,
		state_region: row.state_region,
		country: row.country,
		logo_url: row.logo_url,
		latitude: row.latitude,
		longitude: row.longitude
	};
}

/**
 * @param {Record<string, any>} event
 * @param {Date} now
 */
function isUpcomingOrOngoingEvent(event, now) {
	const startDate = event?.event_start ? new Date(event.event_start) : null;
	const endDate = event?.event_end ? new Date(event.event_end) : null;

	if (endDate && !Number.isNaN(endDate.getTime())) {
		return endDate >= now;
	}

	if (startDate && !Number.isNaN(startDate.getTime())) {
		return startDate >= now;
	}

	return true;
}

/**
 * @param {typeof globalThis.fetch} fetch
 * @param {{
 *   hostGroup?: Record<string, any> | null,
 *   filterEndedEvents?: boolean,
 *   abortOnEventsError?: boolean,
 *   now?: Date
 * }} [options]
 */
export async function loadVolunteerDirectoryData(
	fetch,
	{ hostGroup = null, filterEndedEvents = false, abortOnEventsError = false, now = new Date() } = {}
) {
	const resolvedNow = now instanceof Date ? now : new Date(now);
	const horizon = new Date(resolvedNow);
	horizon.setDate(horizon.getDate() - 7);
	const horizonIso = horizon.toISOString();

	const hostGroupFilter =
		hostGroup && hostGroup.id !== null && hostGroup.id !== undefined
			? `&host_group_id=eq.${hostGroup.id}`
			: '';
	const eventsResp = await fetch(
		`/api/v1/volunteer-events?status=eq.published${hostGroupFilter}&event_start=gte.${horizonIso}&order=event_start.asc&limit=500&select=${VOLUNTEER_EVENT_COLUMNS.join(
			','
		)}`
	);

	const eventsErrorMessage = hostGroup
		? 'Failed to load volunteer events for group page'
		: 'Failed to load volunteer events';

	/** @type {any[]} */
	let eventRows = [];
	if (!eventsResp.ok) {
		if (abortOnEventsError) {
			console.error(eventsErrorMessage);
			return {
				events: [],
				hostGroups: [],
				eventTypes: []
			};
		}
		console.warn(eventsErrorMessage);
	} else {
		const { data, error: eventsError } = await eventsResp.json();
		if (eventsError) {
			if (abortOnEventsError) {
				console.error(eventsErrorMessage, eventsError);
				return {
					events: [],
					hostGroups: [],
					eventTypes: []
				};
			}
			console.warn(eventsErrorMessage, eventsError);
		} else if (Array.isArray(data)) {
			eventRows = data;
		}
	}

	const normalizedEvents = normalizeVolunteerEvents(eventRows);
	const events = filterEndedEvents
		? normalizedEvents.filter((event) => isUpcomingOrOngoingEvent(event, resolvedNow))
		: normalizedEvents;

	const volunteer_opportunities = await loadOpportunities(fetch, events);

	/** @type {Record<string, any>[]} */
	let hostGroups = [];
	if (hostGroup) {
		hostGroups = [projectHostGroup(hostGroup)];
	} else {
		const hostGroupIds = Array.from(
			new Set(
				events.map((event) => event.host_group_id).filter((id) => id !== null && id !== undefined)
			)
		);

		if (hostGroupIds.length) {
			const hostsResp = await fetch(
				`/api/v1/groups?id=in.(${hostGroupIds.join(',')})&select=${HOST_GROUP_COLUMNS.join(',')}`
			);

			if (hostsResp.ok) {
				const { data: hostRows, error: hostError } = await hostsResp.json();
				if (!hostError && Array.isArray(hostRows)) {
					hostGroups = hostRows
						.filter((row) => row && typeof row === 'object')
						.map(projectHostGroup);
				} else if (hostError) {
					console.warn('Failed to load host groups for volunteer events', hostError);
				}
			} else {
				console.warn('Failed to load host groups for volunteer events');
			}

			const resolvedIds = new Set(hostGroups.map((group) => String(group.id).toLowerCase()));
			for (const hostGroupId of hostGroupIds) {
				if (resolvedIds.has(String(hostGroupId).toLowerCase())) continue;
				const flagshipGroup = resolveFlagshipPublicHostGroup(hostGroupId);
				if (!flagshipGroup) continue;
				hostGroups.push({
					...projectHostGroup({
						city: null,
						state_region: null,
						country: null,
						logo_url: null,
						latitude: null,
						longitude: null,
						...flagshipGroup
					}),
					is_published: false
				});
				resolvedIds.add(String(flagshipGroup.id).toLowerCase());
			}
		}
	}

	const typesErrorMessage = hostGroup
		? 'Failed to load volunteer event types for group page'
		: 'Failed to load volunteer event types';

	/** @type {Array<{ slug: any, event_type: any, description: any }>} */
	let eventTypes = [];
	const typesResp = await fetch(
		`/api/v1/volunteer-event-types?select=slug,event_type,description&order=event_type.asc`
	);

	if (typesResp.ok) {
		const { data: typeRows, error: typesError } = await typesResp.json();
		if (!typesError && Array.isArray(typeRows)) {
			eventTypes = typeRows
				.filter((row) => row && typeof row === 'object')
				.map((row) => ({
					slug: row.slug,
					event_type: row.event_type,
					description: row.description
				}));
		} else if (typesError) {
			console.warn(typesErrorMessage, typesError);
		}
	} else {
		console.warn(typesErrorMessage);
	}

	return {
		events,
		volunteer_opportunities,
		hostGroups,
		eventTypes,
		retrievedAt: resolvedNow.toISOString()
	};
}
