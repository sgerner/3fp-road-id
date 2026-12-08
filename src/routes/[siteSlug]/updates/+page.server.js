import { redirect } from '@sveltejs/kit';
import { parseGroupNewsArchiveSearchParams } from '#lib/server/groupNews';
import { loadMicrositeNewsArchive } from '#lib/server/groupSites';

const ARCHIVE_PAGE_SIZE = 24;

export const load = async ({ parent, url }) => {
	const parentData = await parent();
	const { page, search, openSlug } = parseGroupNewsArchiveSearchParams(url.searchParams);
	const archive = await loadMicrositeNewsArchive(parentData.site.group.id, {
		clampPage: true,
		page,
		pageSize: ARCHIVE_PAGE_SIZE,
		search,
		openSlug,
		basePath: parentData.site.basePath || ''
	});
	if ((archive.totalCount || 0) === 0) {
		if (!search) {
			throw redirect(307, parentData.site.basePath || '/');
		}
		const unfilteredArchive = await loadMicrositeNewsArchive(parentData.site.group.id, {
			clampPage: true,
			page: 1,
			pageSize: 1,
			search: '',
			basePath: parentData.site.basePath || ''
		});
		if ((unfilteredArchive.totalCount || 0) === 0) {
			throw redirect(307, parentData.site.basePath || '/');
		}
	}
	const initialOpenSlug = archive.openPost?.slug || '';

	return {
		isMicrosite: true,
		site: parentData.site,
		...archive,
		initialOpenSlug
	};
};
