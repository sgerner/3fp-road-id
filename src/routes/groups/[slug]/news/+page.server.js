import { error } from '@sveltejs/kit';
import {
	getGroupBySlug,
	getGroupNewsClient,
	getGroupNewsPublicReadClient,
	getPublicGroupBySlug,
	loadGroupNewsArchive
} from '#lib/server/groupNews';

const ARCHIVE_PAGE_SIZE = 24;

export const load = async ({ params, cookies, url }) => {
	const { user, supabase } = await getGroupNewsClient(cookies);
	const isAuthenticated = Boolean(user?.id);
	const readClient = isAuthenticated ? supabase : getGroupNewsPublicReadClient();
	const group = isAuthenticated
		? await getGroupBySlug(supabase, params.slug)
		: await getPublicGroupBySlug(readClient, params.slug);

	if (!group) {
		throw error(404, 'Group not found.');
	}

	const requestedPage = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
	const search = url.searchParams.get('q') || '';
	const requestedSlug = (url.searchParams.get('open') || '').trim();

	const archive = await loadGroupNewsArchive(readClient, group.id, {
		isPublic: !isAuthenticated,
		page: requestedPage,
		pageSize: ARCHIVE_PAGE_SIZE,
		search,
		openSlug: requestedSlug
	});
	const initialOpenSlug = archive.openPost?.slug || '';

	return {
		group,
		...archive,
		initialOpenSlug,
		can_edit: false
	};
};
