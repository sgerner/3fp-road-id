import { respond } from '#lib/server/groupApiResponse';
import {
	deleteGroupEmailSendingDomain,
	updateGroupEmailSendingDomain
} from '#lib/server/groupEmailDomains';

export async function PATCH({ params, cookies, request }) {
	const payload = await request.json().catch(() => ({}));
	const result = await updateGroupEmailSendingDomain({
		cookies,
		groupSlug: params.slug,
		domainId: params.id,
		payload
	});
	return respond(result);
}

export async function DELETE({ params, cookies }) {
	const result = await deleteGroupEmailSendingDomain({
		cookies,
		groupSlug: params.slug,
		domainId: params.id
	});
	return respond(result);
}
