import { error, redirect } from '@sveltejs/kit';
import { isFlagshipGroupSlug } from '#lib/donations/constants';
import { parseGroupAssetSearchParams } from '#lib/groups/assets';
import { scopeGroupAssetBuckets } from '#lib/microsites/capabilities';
import { normalizeMicrositeSlug } from '#lib/microsites/host';
import { getGroupAssetsReadClient, listGroupAssetBuckets } from '#lib/server/groupAssets';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';

export const load = async ({ params, cookies, url }) => {
	const requestedSlug = String(params.slug || '').trim();
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	const isAuthenticated = Boolean(accessToken && user?.id);

	if (!isAuthenticated && isFlagshipGroupSlug(requestedSlug)) {
		throw redirect(308, `/3feetplease/assets${url.search || ''}`);
	}

	const supabase = getGroupAssetsReadClient();
	const { data: group, error: groupError } = await supabase
		.from('groups')
		.select('id,slug,microsite_slug,name,logo_url,is_published')
		.eq('slug', requestedSlug)
		.maybeSingle();

	if (groupError) throw error(500, groupError.message);
	if (!group) {
		if (isFlagshipGroupSlug(requestedSlug)) {
			throw redirect(308, `/3feetplease/assets${url.search || ''}`);
		}
		throw error(404, 'Group not found.');
	}

	let canEdit = false;
	if (isAuthenticated) {
		try {
			const requestSupabase = createRequestSupabaseClient(accessToken);
			const { data: profile } = await requestSupabase
				.from('profiles')
				.select('admin')
				.eq('user_id', user.id)
				.maybeSingle();

			if (profile?.admin === true) {
				canEdit = true;
			} else {
				const { data: ownerRows } = await requestSupabase
					.from('group_members')
					.select('user_id')
					.eq('group_id', group.id)
					.eq('user_id', user.id)
					.eq('role', 'owner')
					.limit(1);
				canEdit = Array.isArray(ownerRows) && ownerRows.length > 0;
			}
		} catch (err) {
			console.warn('Failed to resolve group asset edit permissions', err);
			canEdit = false;
		}
	}

	if (!canEdit) {
		if (isFlagshipGroupSlug(group.slug || requestedSlug)) {
			throw redirect(308, `/3feetplease/assets${url.search || ''}`);
		}
		if (group.is_published !== true) {
			throw error(404, 'Group not found.');
		}
	}

	const rawBuckets = await listGroupAssetBuckets(supabase, group.id, { includeEmpty: true }).catch(
		(err) => {
			throw error(500, err?.message || 'Failed to load assets.');
		}
	);
	const normalizedMicrositeSlug = normalizeMicrositeSlug(group.microsite_slug);
	const basePath = normalizedMicrositeSlug ? `/${encodeURIComponent(normalizedMicrositeSlug)}` : '';
	const buckets = scopeGroupAssetBuckets(rawBuckets, {
		basePath,
		internalizeTbag: Boolean(normalizedMicrositeSlug),
		excludeUnavailable: false
	});
	const bucketsWithAssets = buckets.filter((bucket) => bucket.asset_count > 0);
	if (!bucketsWithAssets.length) throw error(404, 'No shared assets found for this group.');

	const { category, q } = parseGroupAssetSearchParams(url.searchParams, {
		defaultCategory: 'all'
	});
	const hasBucketMatch = bucketsWithAssets.some((bucket) => bucket.slug === category);
	const activeBucket = category === 'all' || !hasBucketMatch ? 'all' : category;

	return {
		group,
		buckets: bucketsWithAssets,
		active_bucket: activeBucket,
		q,
		can_edit: canEdit
	};
};
