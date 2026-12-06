import { respond } from '#lib/server/groupApiResponse';
import { unscheduleMembershipEmailCampaign } from '#lib/server/memberships';

export async function POST({ params, cookies }) {
	const result = await unscheduleMembershipEmailCampaign({
		cookies,
		groupSlug: params.slug,
		emailId: params.id
	});
	return respond(result);
}
