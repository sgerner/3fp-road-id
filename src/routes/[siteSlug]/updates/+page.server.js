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
	const initialOpenSlug = archive.openPost?.slug || '';

	return {
		isMicrosite: true,
		site: parentData.site,
		...archive,
		initialOpenSlug
	};
};
