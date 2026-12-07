import { redirect } from '@sveltejs/kit';

export const load = async ({ parent }) => {
	const { site } = await parent();
	const galleryImages = (site?.photoBucket?.image_assets || []).filter(
		(image) => image?.href && !image?.isUnavailable
	);
	if (galleryImages.length === 0) {
		throw redirect(307, site?.basePath || '/');
	}
	return {
		site
	};
};
