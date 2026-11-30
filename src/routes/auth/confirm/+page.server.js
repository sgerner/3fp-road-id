import { extractGroupConfirmationContext } from '#lib/groups/ownerInviteHint';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';

export const load = async ({ url }) => {
	const returnTo = url.searchParams.get('return_to') || '';
	const initialContext = extractGroupConfirmationContext(returnTo);
	if (!initialContext.groupSlug) {
		return { contextGroup: null };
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
				}
			};
		}
	} catch {
		// Non-fatal: client falls back to signed payload hint or humanized slug.
	}

	return { contextGroup: null };
};
