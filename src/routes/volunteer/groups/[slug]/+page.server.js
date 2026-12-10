import { loadVolunteerDirectoryData } from '#lib/server/volunteerDirectory.js';
import { error } from '@sveltejs/kit';

export const load = async (event) => {
	const { params, fetch } = event;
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
	const groupResp = await fetch(
		`/api/v1/groups?slug=eq.${slug}&select=${groupCols.join(',')}&single=maybe`
	);
	const { data: groupRow, error: groupError } = await groupResp.json();

	if (groupError || !groupRow) {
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
