import { loadVolunteerDirectoryData } from '#lib/server/volunteerDirectory.js';
import { error } from '@sveltejs/kit';

export const load = async (event) => {
	const { params, fetch, setHeaders } = event;
	const slug = params.slug?.trim();
	if (!slug) {
		throw error(404, 'Group not found');
	}

	const groupCols = [
		'id',
		'slug',
		'microsite_slug',
		'is_published',
		'name',
		'tagline',
		'city',
		'state_region',
		'country',
		'logo_url',
		'cover_photo_url',
		'website_url',
		'social_links',
		'public_contact_email',
		'public_phone_number',
		'preferred_cta_kind',
		'preferred_cta_label',
		'preferred_cta_url',
		'latitude',
		'longitude'
	];

	let groupResp;
	try {
		groupResp = await fetch(
			`/api/v1/groups?slug=eq.${encodeURIComponent(slug)}&select=${groupCols.join(',')}&single=maybe`
		);
	} catch (err) {
		console.error('Unable to load volunteer group', err);
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(
			503,
			'This volunteer group page is temporarily unavailable. Please try again in a moment.'
		);
	}

	if (groupResp.status === 404) {
		throw error(404, 'Group not found');
	}
	if (!groupResp.ok) {
		console.error('Unable to load volunteer group: upstream status', groupResp.status);
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(
			503,
			'This volunteer group page is temporarily unavailable. Please try again in a moment.'
		);
	}

	let groupPayload;
	try {
		groupPayload = await groupResp.json();
	} catch (err) {
		console.error('Unable to parse volunteer group response', err);
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(
			503,
			'This volunteer group page is temporarily unavailable. Please try again in a moment.'
		);
	}

	if (!groupPayload || typeof groupPayload !== 'object') {
		console.error('Unable to load volunteer group: invalid payload');
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(
			503,
			'This volunteer group page is temporarily unavailable. Please try again in a moment.'
		);
	}

	const { data: groupRow, error: groupError } = groupPayload;

	if (groupError) {
		console.error('Unable to load volunteer group: payload error', groupError);
		setHeaders?.({ 'cache-control': 'no-store' });
		throw error(
			503,
			'This volunteer group page is temporarily unavailable. Please try again in a moment.'
		);
	}
	if (!groupRow) {
		throw error(404, 'Group not found');
	}

	const directoryData = await loadVolunteerDirectoryData(fetch, {
		hostGroup: groupRow,
		filterEndedEvents: true,
		abortOnEventsError: false
	});

	return {
		group: groupRow,
		...directoryData
	};
};
