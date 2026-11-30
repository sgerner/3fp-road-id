import { loadVolunteerDirectoryData } from '#lib/server/volunteerDirectory.js';

export const load = async ({ fetch }) =>
	loadVolunteerDirectoryData(fetch, {
		filterEndedEvents: true,
		abortOnEventsError: true
	});
