import { redirect } from '@sveltejs/kit';
import { buildGroupPath } from '#lib/server/groupRouting.js';

export function GET({ params }) {
	const groupPath = buildGroupPath(params?.slug);
	if (!groupPath) {
		redirect(303, '/groups');
	}
	redirect(303, `${groupPath}?claim=1#claim-heading`);
}

export const HEAD = GET;
