export const VOLUNTEER_EVENT_COLUMNS = Object.freeze([
	'id',
	'slug',
	'title',
	'summary',
	'description',
	'event_start',
	'event_end',
	'timezone',
	'location_name',
	'location_address',
	'latitude',
	'longitude',
	'host_group_id',
	'event_type_slug',
	'status',
	'max_volunteers'
]);

/**
 * @param {unknown} value
 * @returns {any[]}
 */
function filterExplorerItems(value) {
	return Array.isArray(value) ? value.filter(Boolean) : [];
}

/**
 * @param {any} rows
 * @returns {Record<string, any>[]}
 */
export function normalizeVolunteerEvents(rows) {
	if (!Array.isArray(rows)) return [];
	return rows
		.filter((row) => row && typeof row === 'object')
		.map((row) => {
			/** @type {Record<string, any>} */
			const event = {};
			for (const column of VOLUNTEER_EVENT_COLUMNS) {
				event[column] = row[column];
			}
			return event;
		});
}

/**
 * @param {Record<string, any> | null | undefined} [data]
 * @returns {{
 *   eventsData: any[],
 *   hostGroupsData: any[],
 *   eventTypesData: any[],
 *   hostOrgsData: any[],
 *   opportunitiesData: any[],
 *   user: any
 * }}
 */
export function buildVolunteerExplorerProps(data) {
	return {
		eventsData: filterExplorerItems(data?.events ?? []),
		hostGroupsData: filterExplorerItems(data?.hostGroups ?? []),
		eventTypesData: filterExplorerItems(data?.eventTypes ?? []),
		hostOrgsData: filterExplorerItems(data?.hostOrgs ?? data?.organizations ?? []),
		opportunitiesData: filterExplorerItems(
			data?.volunteer_opportunities ?? data?.volunteerOpportunities ?? []
		),
		user: data?.user ?? null
	};
}
