import { respond } from '#lib/server/groupApiResponse';
import { cancelMembershipEmailCampaign } from '#lib/server/memberships';

export async function POST({ params, cookies }) {
	const result = await cancelMembershipEmailCampaign({
		cookies,
		groupSlug: params.slug,
		emailId: params.id
	});
	return respond(result);
}
