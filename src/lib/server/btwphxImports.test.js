import assert from 'node:assert/strict';
import test from 'node:test';
import { importBtwPhxCalendar, parseBtwPhxCalendarData } from './btwphx-imports.js';

function sourceEvent(overrides = {}) {
	return {
		id: 'event-1',
		title: 'Saturday Ride',
		location: 'Phoenix, AZ',
		description: 'A no-drop ride.',
		timezone: 'America/Phoenix',
		startDate: '2026-09-19',
		endDate: '2026-09-19',
		startHour: 7,
		startMinutes: 0,
		endHour: 9,
		endMinutes: 0,
		...overrides
	};
}

test('parseBtwPhxCalendarData accepts the current Eventscalendar response envelope', () => {
	const parsed = parseBtwPhxCalendarData({ result: true, value: [sourceEvent()] });

	assert.equal(parsed.projectId, 'proj_W0ZyzxfO5LSngvzL903Xy');
	assert.equal(parsed.events.length, 1);
	assert.equal(parsed.events[0].id, 'event-1');
});

test('parseBtwPhxCalendarData keeps accepting the legacy response envelope', () => {
	const parsed = parseBtwPhxCalendarData({
		project: { id: 'legacy-project', data: { events: [sourceEvent()] } }
	});

	assert.equal(parsed.projectId, 'legacy-project');
	assert.equal(parsed.events.length, 1);
});

test('importBtwPhxCalendar requests the current Eventscalendar endpoint with GET', async () => {
	/** @type {any} */
	let request;
	const fetchHttp = async (url, options) => {
		request = { url, options };
		return new Response(JSON.stringify({ result: true, value: [sourceEvent()] }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};

	/** @type {any} */
	const result = await importBtwPhxCalendar(
		{},
		{
			dryRun: true,
			onlyNew: false,
			skipGeocoding: true,
			skipImageUpload: true,
			fetchHttp
		}
	);

	assert.equal(request.options.method, 'GET');
	assert.match(
		request.url,
		/\/api\/v0\.1\/projects\/proj_W0ZyzxfO5LSngvzL903Xy\/data\/public\/events/
	);
	assert.equal(result.feedEventCount, 1);
	assert.equal(result.candidateEventCount, 1);
	assert.equal(result.mapped.length, 1);
});

test('importBtwPhxCalendar keeps venue separate from organizer labels and falls back when link text is corrupted', async () => {
	const fetchHttp = async () =>
		new Response(
			JSON.stringify({
				result: true,
				value: [
					sourceEvent({
						id: 'btw-organizer-label',
						title: 'Saturday Morning Shop Ride',
						location: '1427 E Southern Ave, Tempe, AZ',
						links: [{ url: 'https://spokes.example/rides', text: 'Spokes on Southern' }]
					}),
					sourceEvent({
						id: 'btw-echoed-title',
						title: 'Sunday Coffee Spin',
						location: 'Cartel Roasting Co, 225 W University Dr, Tempe, AZ',
						description: 'Friendly social roll, no drop pace.',
						links: [{ url: 'https://coffee.example/rides', text: 'Sunday Coffee Spin' }]
					})
				]
			}),
			{
				status: 200,
				headers: { 'content-type': 'application/json' }
			}
		);

	/** @type {any} */
	const result = await importBtwPhxCalendar(
		{},
		{
			dryRun: true,
			onlyNew: false,
			requireGeocoding: false,
			skipGeocoding: true,
			skipImageUpload: true,
			fetchHttp
		}
	);

	assert.equal(result.mapped.length, 2);
	assert.equal(result.mapped[0].activity.start_location_name, '1427 E Southern Ave');
	assert.equal(result.mapped[0].ride.external_event_url, null);
	assert.equal(result.mapped[0].ride.external_group_url, 'https://spokes.example/rides');
	assert.equal(result.mapped[0].ride.external_organizer_name, 'Spokes on Southern');
	assert.equal(result.mapped[1].activity.start_location_name, 'Cartel Roasting Co');
	assert.equal(result.mapped[1].ride.is_no_drop, true);
});

test('parseBtwPhxCalendarData drops v5.airtableusercontent.com attachments on Summer Night Ride and unwraps Google redirect links', async () => {
	const fetchHttp = async () =>
		new Response(
			JSON.stringify({
				result: true,
				value: [
					sourceEvent({
						id: 'btw-summer-night-ride',
						title: 'Summer Night Ride',
						location: 'Civic Space Park, 424 N Central Ave, Phoenix, AZ',
						links: [
							{
								url: 'https://v5.airtableusercontent.com/v3/u/50/50/1770000000000/xyz/summer-night-flyer.jpg',
								text: 'Flyer'
							}
						]
					}),
					sourceEvent({
						id: 'btw-google-redirect-instagram',
						title: 'Phoenix Downtempo',
						location: 'Hance Park, Phoenix, AZ',
						links: [
							{
								url: 'https://www.google.com/url?q=https%3A%2F%2Fwww.instagram.com%2Fphxdowntemporide%2F%3Futm_source%3Dcalendar%26fbclid%3DIwAR99&sa=D',
								text: 'Phoenix Downtempo'
							}
						]
					})
				]
			}),
			{
				status: 200,
				headers: { 'content-type': 'application/json' }
			}
		);

	/** @type {any} */
	const result = await importBtwPhxCalendar(
		{},
		{
			dryRun: true,
			onlyNew: false,
			requireGeocoding: false,
			skipGeocoding: true,
			skipImageUpload: true,
			fetchHttp
		}
	);

	assert.equal(result.mapped.length, 2);
	assert.equal(result.mapped[0].ride.external_event_url, null);
	assert.equal(result.mapped[0].ride.external_group_url, null);
	assert.equal(result.mapped[1].ride.external_event_url, null);
	assert.equal(
		result.mapped[1].ride.external_group_url,
		'https://www.instagram.com/phxdowntemporide/'
	);
	assert.equal(result.mapped[1].ride.external_organizer_name, 'Phoenix Downtempo');
});
