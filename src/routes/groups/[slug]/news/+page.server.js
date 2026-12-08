import { error } from '@sveltejs/kit';
import { sanitizeGroupMediaFields } from '#lib/media/storageUrls.js';
import { normalizeMicrositeSlug } from '#lib/microsites/host';
import {
	canViewerReadPrivateGroupNews,
	getGroupBySlug,
	getGroupNewsClient,
	getGroupNewsPublicReadClient,
	getPublicGroupBySlug,
	loadGroupNewsArchive,
	parseGroupNewsArchiveSearchParams
} from '#lib/server/groupNews';

const ARCHIVE_PAGE_SIZE = 24;

export const load = async ({ params, cookies, url }) => {
	const { user, supabase } = await getGroupNewsClient(cookies);
	const isAuthenticated = Boolean(user?.id);
	const readClient = isAuthenticated ? supabase : getGroupNewsPublicReadClient();
	const group = sanitizeGroupMediaFields(
		isAuthenticated
			? await getGroupBySlug(supabase, params.slug)
			: await getPublicGroupBySlug(readClient, params.slug)
	);

	if (!group) {
		throw error(404, 'Group not found.');
	}

	const canReadPrivate = isAuthenticated
		? await canViewerReadPrivateGroupNews(supabase, group.id, user.id)
		: false;

	const { page, search, openSlug } = parseGroupNewsArchiveSearchParams(url.searchParams);
	const micrositeSlug = normalizeMicrositeSlug(group.microsite_slug);
	const basePath = micrositeSlug ? `/${encodeURIComponent(micrositeSlug)}` : '';

	const archive = await loadGroupNewsArchive(readClient, group.id, {
		isPublic: !isAuthenticated,
		includePrivate: canReadPrivate,
		clampPage: true,
		page,
		pageSize: ARCHIVE_PAGE_SIZE,
		search,
		openSlug,
		basePath
	});
	const initialOpenSlug = archive.openPost?.slug || '';

	return {
		group,
		...archive,
		initialOpenSlug,
		can_edit: false
	};
};
