import { error } from '@sveltejs/kit';
import {
	buildGroupNewsView,
	getGroupBySlug,
	getGroupNewsClient,
	getGroupNewsPostBySlug,
	getGroupNewsProfilesMap,
	getGroupNewsPublicReadClient,
	getPublicGroupBySlug,
	getPublicGroupNewsPostBySlug,
	listPublicGroupNewsSummaries,
	listPublishedGroupNewsSummaries
} from '#lib/server/groupNews';

const ARCHIVE_PAGE_SIZE = 24;

function stripRawBodyFromOpenView(postView) {
	if (!postView || typeof postView !== 'object') return null;
	const { body_markdown: _unusedBodyMarkdown, ...rest } = postView;
	return rest;
}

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
	const rawSearch = url.searchParams.get('q') || '';
	const requestedSlug = (url.searchParams.get('open') || '').trim();

	const fetchSummaries = (pageNumber) =>
		isAuthenticated
			? listPublishedGroupNewsSummaries(supabase, group.id, {
					page: pageNumber,
					pageSize: ARCHIVE_PAGE_SIZE,
					search: rawSearch
				})
			: listPublicGroupNewsSummaries(readClient, group.id, {
					page: pageNumber,
					pageSize: ARCHIVE_PAGE_SIZE,
					search: rawSearch
				});

	const fetchOpenPost = async () => {
		if (!requestedSlug) return null;
		const rawPost = isAuthenticated
			? await getGroupNewsPostBySlug(supabase, group.id, requestedSlug)
			: await getPublicGroupNewsPostBySlug(readClient, group.id, requestedSlug);
		if (!rawPost) return null;

		const profiles = await getGroupNewsProfilesMap(readClient, [
			rawPost.created_by_user_id,
			rawPost.updated_by_user_id
		]);
		const fullView = await buildGroupNewsView(rawPost, { profiles });
		return stripRawBodyFromOpenView(fullView);
	};

	const [initialArchive, openPost] = await Promise.all([
		fetchSummaries(requestedPage),
		fetchOpenPost()
	]);

	const totalPages = Math.max(1, Math.ceil(initialArchive.totalCount / initialArchive.pageSize));
	const normalizedPage = requestedPage > totalPages ? totalPages : requestedPage;
	const finalArchive =
		normalizedPage === initialArchive.page ? initialArchive : await fetchSummaries(normalizedPage);
	const initialOpenSlug = openPost?.slug || '';

	return {
		group,
		posts: finalArchive.posts,
		totalCount: finalArchive.totalCount,
		page: finalArchive.page,
		pageSize: finalArchive.pageSize,
		search: finalArchive.search,
		openPost,
		initialOpenSlug,
		can_edit: false
	};
};
