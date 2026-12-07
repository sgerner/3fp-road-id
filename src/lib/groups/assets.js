import { safeNavigationUrl } from '../security/urls.js';

export const GROUP_ASSET_BUCKET = 'group-assets';
export const GROUP_ASSET_MAX_FILE_BYTES = 25 * 1024 * 1024;

const GROUP_ASSET_BUCKET_META = {
	photos: {
		slug: 'photos',
		label: 'Photos',
		description: 'Upload image galleries for the public group page.',
		emptyLabel: 'No photos yet',
		sectionType: 'gallery',
		sectionName: 'Photos'
	},
	files: {
		slug: 'files',
		label: 'Files',
		description: 'Upload PDFs, waivers, flyers, maps, and other downloadable documents.',
		emptyLabel: 'No files yet',
		sectionType: 'documents',
		sectionName: 'Files'
	},
	links: {
		slug: 'links',
		label: 'Links',
		description: 'Share registration pages, useful resources, and partner links.',
		emptyLabel: 'No links yet',
		sectionType: 'links',
		sectionName: 'Links'
	}
};

export const GROUP_ASSET_BUCKETS = Object.keys(GROUP_ASSET_BUCKET_META);
export const GROUP_ASSET_CATEGORIES = ['all', ...GROUP_ASSET_BUCKETS];

function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export function slugifyGroupAssetSegment(value) {
	return cleanText(value)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
}

export function cleanGroupAssetBucket(value) {
	const normalized = cleanText(value).toLowerCase();
	return GROUP_ASSET_BUCKETS.includes(normalized) ? normalized : 'files';
}

export function cleanGroupAssetSearchQuery(value) {
	return cleanText(value);
}

export function cleanGroupAssetCategory(
	value,
	fallback = 'all',
	allowedCategories = GROUP_ASSET_CATEGORIES
) {
	const normalized = cleanText(value).toLowerCase();
	const allowed =
		Array.isArray(allowedCategories) && allowedCategories.length
			? allowedCategories
			: GROUP_ASSET_CATEGORIES;
	if (allowed.includes(normalized)) return normalized;
	const normalizedFallback = cleanText(fallback).toLowerCase();
	return allowed.includes(normalizedFallback) ? normalizedFallback : allowed[0] || 'all';
}

export function parseGroupAssetSearchParams(
	searchParams,
	{ defaultCategory = 'all', allowedCategories = GROUP_ASSET_CATEGORIES } = {}
) {
	const params =
		searchParams instanceof URL
			? searchParams.searchParams
			: searchParams && typeof searchParams.get === 'function'
				? searchParams
				: null;
	const allowed =
		Array.isArray(allowedCategories) && allowedCategories.length
			? allowedCategories
			: GROUP_ASSET_CATEGORIES;
	const rawBucket = cleanText(params?.get('bucket')).toLowerCase();
	const rawPanel = cleanText(params?.get('panel')).toLowerCase();

	let category = cleanGroupAssetCategory(defaultCategory, 'all', allowed);
	if (rawBucket && allowed.includes(rawBucket)) {
		category = rawBucket;
	} else if (rawPanel && allowed.includes(rawPanel)) {
		category = rawPanel;
	}

	const q = cleanGroupAssetSearchQuery(params?.get('q'));
	return {
		category,
		q,
		hasExplicitCategory: Boolean(
			(rawBucket && allowed.includes(rawBucket)) || (rawPanel && allowed.includes(rawPanel))
		)
	};
}

export function assetMatchesGroupAssetQuery(asset, query) {
	const q = cleanGroupAssetSearchQuery(query).toLowerCase();
	if (!q) return true;
	const haystack = [
		asset?.title,
		asset?.description,
		asset?.file_name,
		asset?.fileName,
		asset?.bucketName,
		asset?.external_url,
		asset?.externalUrl,
		asset?.href
	]
		.filter(Boolean)
		.join(' ')
		.toLowerCase();
	return haystack.includes(q);
}

export function filterGroupAssetsByQuery(assets = [], query = '') {
	if (!Array.isArray(assets)) return [];
	const q = cleanGroupAssetSearchQuery(query);
	if (!q) return assets;
	return assets.filter((asset) => assetMatchesGroupAssetQuery(asset, q));
}

export function buildGroupAssetSearchHref(
	baseHref = '?',
	{ category = 'all', q = '', paramName = 'bucket', omitAllCategory = false } = {}
) {
	const rawBase = cleanText(baseHref) || '?';
	const basePath = rawBase === '?' ? '' : rawBase.split('?')[0];
	const params = new URLSearchParams();
	const normalizedCategory = cleanGroupAssetCategory(category, 'all');
	if (!(omitAllCategory && normalizedCategory === 'all')) {
		params.set(paramName, normalizedCategory);
	}
	const normalizedQuery = cleanGroupAssetSearchQuery(q);
	if (normalizedQuery) {
		params.set('q', normalizedQuery);
	}
	const search = params.toString();
	if (!basePath) {
		return search ? `?${search}` : '?';
	}
	return search ? `${basePath}?${search}` : basePath;
}

export function buildLegacyGroupAssetPanelRedirect(slug, urlOrSearchParams) {
	const cleanedSlug = cleanText(slug);
	if (!cleanedSlug) return '';
	const params =
		urlOrSearchParams instanceof URL
			? urlOrSearchParams.searchParams
			: urlOrSearchParams && typeof urlOrSearchParams.get === 'function'
				? urlOrSearchParams
				: null;
	if (!params) return '';
	const rawPanel = cleanText(params.get('panel'));
	if (!rawPanel) return '';
	const { category, q } = parseGroupAssetSearchParams(params, { defaultCategory: 'all' });
	return buildGroupAssetSearchHref(`/groups/${encodeURIComponent(cleanedSlug)}/assets`, {
		category,
		q
	});
}

export function getGroupAssetBucketMeta(bucket) {
	return GROUP_ASSET_BUCKET_META[cleanGroupAssetBucket(bucket)];
}

function isGroupAssetLink(asset) {
	return cleanText(asset?.asset_kind || asset?.assetKind).toLowerCase() === 'link';
}

function isGroupAssetImage(asset) {
	const mimeType = cleanText(asset?.mime_type || asset?.mimeType).toLowerCase();
	return mimeType.startsWith('image/');
}

function isGroupAssetPdf(asset) {
	const mimeType = cleanText(asset?.mime_type || asset?.mimeType).toLowerCase();
	return mimeType === 'application/pdf';
}

function isGroupAssetFile(asset) {
	return !isGroupAssetLink(asset);
}

function isGroupAssetDocument(asset) {
	return isGroupAssetFile(asset) && !isGroupAssetImage(asset);
}

function deriveGroupAssetBucket(asset) {
	if (isGroupAssetLink(asset)) return 'links';
	if (isGroupAssetImage(asset)) return 'photos';
	return 'files';
}

function isLegacyUnprovisionedGroupStorageUrl(rawUrl, asset) {
	const clean = cleanText(rawUrl);
	if (!clean) return false;
	try {
		const parsed = new URL(clean);
		const host = parsed.hostname.toLowerCase();
		const pathname = parsed.pathname;
		if (
			/\/storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/group-assets\//i.test(
				pathname
			)
		) {
			return true;
		}
		if (
			(host === 'vhrvkhrvdtzgpagcmkzd.supabase.co' || host === 'supabase.3fp.org') &&
			pathname.includes('/storage/v1/')
		) {
			return true;
		}
		if (
			cleanText(asset?.bucket_id || asset?.bucketId).toLowerCase() === GROUP_ASSET_BUCKET &&
			pathname.includes('/storage/v1/')
		) {
			return true;
		}
	} catch {
		return false;
	}
	return false;
}

function resolveGroupAssetLinkState(asset) {
	if (isGroupAssetLink(asset)) {
		const href = safeNavigationUrl(
			asset?.external_url || asset?.externalUrl || asset?.file_url || asset?.fileUrl
		);
		return { href, isUnavailable: false };
	}

	const directExternalUrl = safeNavigationUrl(asset?.external_url || asset?.externalUrl);
	if (directExternalUrl) {
		return { href: directExternalUrl, isUnavailable: false };
	}

	const sourceUrl = safeNavigationUrl(asset?.metadata?.source_url || asset?.metadata?.sourceUrl);
	const rawFileUrl = cleanText(asset?.file_url || asset?.fileUrl);

	if (isLegacyUnprovisionedGroupStorageUrl(rawFileUrl, asset)) {
		if (sourceUrl) {
			return { href: sourceUrl, isUnavailable: false };
		}
		return { href: '', isUnavailable: isGroupAssetDocument(asset) };
	}

	const safeFileUrl = safeNavigationUrl(rawFileUrl);
	if (safeFileUrl) {
		return { href: safeFileUrl, isUnavailable: false };
	}
	if (sourceUrl) {
		return { href: sourceUrl, isUnavailable: false };
	}

	return { href: '', isUnavailable: Boolean(rawFileUrl) && isGroupAssetDocument(asset) };
}

function getGroupAssetTitle(asset) {
	return (
		cleanText(asset?.title) ||
		cleanText(asset?.file_name || asset?.fileName) ||
		cleanText(asset?.external_url || asset?.externalUrl) ||
		'Untitled resource'
	);
}

function formatGroupAssetSize(sizeBytes) {
	const numeric = Number(sizeBytes);
	if (!Number.isFinite(numeric) || numeric <= 0) return '';
	if (numeric < 1024) return `${numeric} B`;
	if (numeric < 1024 * 1024) return `${Math.round(numeric / 1024)} KB`;
	return `${(numeric / (1024 * 1024)).toFixed(1)} MB`;
}

function formatGroupAssetDate(value) {
	if (!value) return '';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '';
	return new Intl.DateTimeFormat(undefined, {
		month: 'short',
		day: 'numeric',
		year: 'numeric'
	}).format(date);
}

function normalizeGroupAsset(asset) {
	const title = getGroupAssetTitle(asset);
	const { href, isUnavailable } = resolveGroupAssetLinkState(asset);
	const normalized = {
		...asset,
		title,
		href,
		isUnavailable,
		asset_kind: isGroupAssetLink(asset) ? 'link' : 'file',
		isLink: isGroupAssetLink(asset),
		isFile: isGroupAssetFile(asset),
		isImage: isGroupAssetImage(asset),
		isPdf: isGroupAssetPdf(asset),
		isDocument: isGroupAssetDocument(asset),
		bucket: deriveGroupAssetBucket(asset),
		sizeLabel: formatGroupAssetSize(asset?.size_bytes || asset?.sizeBytes),
		createdLabel: formatGroupAssetDate(asset?.created_at || asset?.createdAt)
	};
	return normalized;
}

function sortGroupAssets(assets = []) {
	return [...assets].sort((a, b) => {
		const aOrder = Number(a?.sort_order ?? a?.sortOrder);
		const bOrder = Number(b?.sort_order ?? b?.sortOrder);
		if (Number.isFinite(aOrder) && Number.isFinite(bOrder) && aOrder !== bOrder) {
			return aOrder - bOrder;
		}
		const aTime =
			new Date(a?.updated_at || a?.updatedAt || a?.created_at || a?.createdAt || 0).getTime() || 0;
		const bTime =
			new Date(b?.updated_at || b?.updatedAt || b?.created_at || b?.createdAt || 0).getTime() || 0;
		return bTime - aTime;
	});
}

export function isUsableGroupAsset(asset) {
	return Boolean(asset && !asset.isUnavailable && asset.href);
}

function normalizeGroupAssetBucket(bucket, assets = []) {
	const normalizedAssets = sortGroupAssets(
		assets
			.map(normalizeGroupAsset)
			.filter((asset) => Boolean(asset.href) || (asset.isDocument && asset.isUnavailable))
	);
	const usableAssets = normalizedAssets.filter(isUsableGroupAsset);
	const meta = getGroupAssetBucketMeta(bucket);
	return {
		slug: meta.slug,
		label: meta.label,
		description: meta.description,
		emptyLabel: meta.emptyLabel,
		assets: normalizedAssets,
		asset_count: normalizedAssets.length,
		usable_asset_count: usableAssets.length,
		image_assets: normalizedAssets.filter((asset) => asset.isImage),
		file_assets: normalizedAssets.filter((asset) => asset.isFile),
		document_assets: normalizedAssets.filter((asset) => asset.isDocument),
		link_assets: normalizedAssets.filter((asset) => asset.isLink)
	};
}

export function groupGroupAssetsByBucket(assets = [], { includeEmpty = false } = {}) {
	const buckets = Object.fromEntries(
		GROUP_ASSET_BUCKETS.map((bucket) => [bucket, normalizeGroupAssetBucket(bucket, [])])
	);

	for (const asset of assets.map(normalizeGroupAsset)) {
		const bucket = deriveGroupAssetBucket(asset);
		const list = buckets[bucket]?.assets ?? [];
		buckets[bucket] = normalizeGroupAssetBucket(bucket, [...list, asset]);
	}

	return GROUP_ASSET_BUCKETS.map((bucket) => buckets[bucket]).filter(
		(bucket) => includeEmpty || bucket.asset_count > 0
	);
}

/**
 * Computes the clamped horizontal `scrollLeft` needed to center the active thumbnail
 * inside a multi-photo lightbox thumbnail strip, returning `null` when scrolling
 * should be skipped (missing container, single-photo lightbox, or out-of-bounds index).
 *
 * @param {any} container
 * @param {number} activeIndex
 * @param {number} [totalCount]
 * @returns {number | null}
 */
export function resolveActiveThumbnailScrollLeft(
	container,
	activeIndex,
	totalCount = container?.children?.length ?? 0
) {
	const count = Number(totalCount) || 0;
	if (!container || count <= 1) return null;
	if (!Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex >= count) return null;

	const activeThumb = container.children?.[activeIndex];
	if (!activeThumb) return null;

	const containerWidth = Number(container.clientWidth || 0);
	const scrollWidth = Number(container.scrollWidth || 0);
	if (containerWidth <= 0 || scrollWidth <= containerWidth) return 0;

	const rawOffsetLeft = Number(activeThumb.offsetLeft || 0);
	const relativeLeft =
		activeThumb.offsetParent === container
			? rawOffsetLeft
			: rawOffsetLeft - Number(container.offsetLeft || 0);
	const thumbWidth = Number(activeThumb.offsetWidth || activeThumb.clientWidth || 0);
	const maxScrollLeft = Math.max(0, scrollWidth - containerWidth);
	const centeredScrollLeft = relativeLeft - (containerWidth - thumbWidth) / 2;

	return Math.round(Math.max(0, Math.min(maxScrollLeft, centeredScrollLeft)));
}
