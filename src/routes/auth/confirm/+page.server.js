import { extractGroupConfirmationContext } from '#lib/groups/ownerInviteHint';
import { resolveOwnerInviteTtlMinutes } from '#lib/server/groupOwnerInvites';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';

export const load = async ({ url }) => {
	const ownerInviteTtlMinutes = resolveOwnerInviteTtlMinutes();
	const returnTo = url.searchParams.get('return_to') || '';
	const initialContext = extractGroupConfirmationContext(returnTo, {
		defaultTtlMinutes: ownerInviteTtlMinutes
	});
	if (!initialContext.groupSlug) {
		return { contextGroup: null, ownerInviteTtlMinutes };
	}

	try {
		const publicSupabase = createRequestSupabaseClient(null);
		const { data: group } = await publicSupabase
			.from('groups')
			.select('slug, name')
			.eq('slug', initialContext.groupSlug)
			.maybeSingle();
		if (group?.slug) {
			return {
				contextGroup: {
					slug: String(group.slug),
					name: String(group.name || '').trim()
				},
				ownerInviteTtlMinutes
			};
		}
	} catch {
		// Non-fatal: client falls back to signed payload hint or humanized slug.
	}

	return { contextGroup: null, ownerInviteTtlMinutes };
};
