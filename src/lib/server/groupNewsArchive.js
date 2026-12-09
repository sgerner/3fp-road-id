import { renderLearnMarkdown } from '#lib/learn/markdown.js';
import { estimateReadMinutes } from '#lib/learn/readingAid.js';
import { sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';
import { scopeMicrositeHref } from '#lib/microsites/capabilities.js';
import {
	isTbagLegacyUrl,
	mapTbagLegacyUrl,
	TBAG_SOURCE_NAME
} from '#lib/microsites/tempeBicycleActionGroup.js';
import {
	PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS,
	applyGroupNewsSearchFilter,
	buildGroupNewsPreviewText,
	getGroupNewsProfilesMap,
	getPublicGroupNewsPostBySlug,
	listPublicGroupNewsSummaries,
	normalizeGroupNewsSearch
} from '#lib/server/groupNewsPublic.js';

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

const PUBLIC_GROUP_NEWS_SUMMARY_FIELD_SET = PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS.split(',');

function stripRawBodyFromOpenView(postView) {
	if (!postView || typeof postView !== 'object') return null;
	const { body_markdown: _unusedBodyMarkdown, ...rest } = postView;
	return rest;
}

export function isGroupNewsPublished(post) {
	return Boolean(post?.published_at);
}

/**
 * @param {any} supabase
 * @param {any} groupId
 * @param {{ page?: number | string, pageSize?: number | string, search?: string, includePrivate?: boolean }} [options]
 */
export async function listPublishedGroupNewsSummaries(
	supabase,
	groupId,
	{ page = 1, pageSize = 24, search = '', includePrivate = false } = {}
) {
	const normalizedPage = Math.max(1, Number.parseInt(String(page), 10) || 1);
	const normalizedPageSize = Math.min(48, Math.max(6, Number.parseInt(String(pageSize), 10) || 24));
	const normalizedSearch = normalizeGroupNewsSearch(search);
	const offset = (normalizedPage - 1) * normalizedPageSize;
	const selectColumns = includePrivate
		? `${PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS},is_private`
		: PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS;
	let query = supabase
		.from('group_news_posts')
		.select(selectColumns, { count: 'exact' })
		.eq('group_id', groupId)
		.not('published_at', 'is', null);

	if (!includePrivate) {
		query = query.eq('is_private', false);
	}

	query = query
		.order('published_at', { ascending: false, nullsFirst: false })
		.order('created_at', { ascending: false })
		.range(offset, offset + normalizedPageSize - 1);

	if (normalizedSearch) {
		query = applyGroupNewsSearchFilter(query, normalizedSearch);
	}

	const { data, count, error: queryError } = await query;
	if (queryError) throw queryError;

	return {
		posts: (data ?? [])
			.filter(
				(post) => Boolean(post?.published_at) && (includePrivate || post?.is_private !== true)
			)
			.map((post) => {
				const projected = Object.fromEntries(
					PUBLIC_GROUP_NEWS_SUMMARY_FIELD_SET.filter((key) => post?.[key] !== undefined).map(
						(key) => [key, post[key]]
					)
				);
				return {
					...projected,
					cover_image_url: sanitizeStorageMediaUrl(projected.cover_image_url),
					...(includePrivate ? { is_private: Boolean(post?.is_private) } : {}),
					preview_text:
						buildGroupNewsPreviewText(projected) || 'Open to read the full update from the archive.'
				};
			}),
		totalCount: Number(count || 0),
		page: normalizedPage,
		pageSize: normalizedPageSize,
		search: normalizedSearch
	};
}

export async function getGroupNewsPostBySlug(
	supabase,
	groupId,
	newsSlug,
	{ includeDrafts = false, includePrivate = false } = {}
) {
	let query = supabase
		.from('group_news_posts')
		.select('*')
		.eq('group_id', groupId)
		.eq('slug', newsSlug);

	if (!includeDrafts) {
		query = query.not('published_at', 'is', null);
		if (!includePrivate) {
			query = query.eq('is_private', false);
		}
	}

	const { data, error: queryError } = await query.maybeSingle();
	if (queryError) throw queryError;
	if (!data) return null;
	if (!includeDrafts && !includePrivate && data.is_private === true) return null;
	return {
		...data,
		is_published: isGroupNewsPublished(data),
		preview_text: buildGroupNewsPreviewText(data)
	};
}

function scopeArchiveHtmlLinks(html, basePath = '', { internalizeTbag = false } = {}) {
	let output = String(html || '');
	if (internalizeTbag) {
		output = output.replace(/<img\b[^>]*>/gi, (tag) => {
			const source = tag.match(/\bsrc=(['"])(.*?)\1/i)?.[2] || '';
			return source && isTbagLegacyUrl(source) ? '' : tag;
		});
	}
	return output.replace(/href=(['"])(.*?)\1/gi, (match, quote, href) => {
		const mapped = internalizeTbag ? mapTbagLegacyUrl(href) : href;
		const scoped = scopeMicrositeHref(mapped, basePath);
		return scoped === href ? match : `href=${quote}${scoped}${quote}`;
	});
}

/** @internal */
export function internalizeTbagArchiveHtml(html, basePath = '') {
	return scopeArchiveHtmlLinks(html, basePath, { internalizeTbag: true });
}

/** @internal */
export async function buildGroupNewsView(post, { profiles = new Map(), basePath = '' } = {}) {
	const isImportedTbagPost =
		isTbagLegacyUrl(post?.source_url) || safeTrim(post?.source_name) === TBAG_SOURCE_NAME;
	const bodyHtml = await renderLearnMarkdown(post?.body_markdown || '');
	const normalizedBasePath = safeTrim(basePath);
	const resolvedBodyHtml = isImportedTbagPost
		? internalizeTbagArchiveHtml(bodyHtml, normalizedBasePath)
		: normalizedBasePath
			? scopeArchiveHtmlLinks(bodyHtml, normalizedBasePath)
			: bodyHtml;
	return {
		...post,
		is_published: isGroupNewsPublished(post),
		cover_image_url:
			isImportedTbagPost && isTbagLegacyUrl(post?.cover_image_url)
				? null
				: sanitizeStorageMediaUrl(post?.cover_image_url),
		bodyHtml: resolvedBodyHtml,
		preview_text: buildGroupNewsPreviewText(post),
		estimatedReadMinutes: estimateReadMinutes(post?.body_markdown || ''),
		authorProfile: profiles.get(post?.created_by_user_id) ?? null,
		editorProfile: profiles.get(post?.updated_by_user_id) ?? null
	};
}

/**
 * @param {URLSearchParams | URL | { searchParams?: URLSearchParams } | string | null | undefined} [input]
 * @returns {{ page: number, search: string, openSlug: string }}
 */
export function parseGroupNewsArchiveSearchParams(input) {
	const searchParams =
		input && typeof input === 'object' && typeof (/** @type {any} */ (input).get) === 'function'
			? /** @type {URLSearchParams} */ (input)
			: input &&
				  typeof input === 'object' &&
				  typeof (/** @type {any} */ (input).searchParams?.get) === 'function'
				? /** @type {URLSearchParams} */ (/** @type {any} */ (input).searchParams)
				: typeof input === 'string'
					? new URLSearchParams(input)
					: new URLSearchParams();

	return {
		page: Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1),
		search: searchParams.get('q') || '',
		openSlug: safeTrim(searchParams.get('open'))
	};
}

/**
 * @param {any} client
 * @param {any} groupId
 * @param {{
 *   isPublic?: boolean,
 *   includePrivate?: boolean,
 *   clampPage?: boolean,
 *   includeRawBody?: boolean,
 *   page?: number | string,
 *   pageSize?: number | string,
 *   search?: string,
 *   openSlug?: string,
 *   basePath?: string
 * }} [options]
 */
export async function loadGroupNewsArchive(
	client,
	groupId,
	{
		isPublic = false,
		includePrivate = false,
		clampPage = true,
		includeRawBody = false,
		page = 1,
		pageSize = 24,
		search = '',
		openSlug = '',
		basePath = ''
	} = {}
) {
	const allowPrivate = !isPublic && Boolean(includePrivate);
	const requestedPage = Math.max(1, Number.parseInt(String(page), 10) || 1);
	const listSummaries = isPublic ? listPublicGroupNewsSummaries : listPublishedGroupNewsSummaries;
	const initialArchive = await listSummaries(client, groupId, {
		page: requestedPage,
		pageSize,
		search,
		...(allowPrivate ? { includePrivate: true } : {})
	});
	const totalPages = Math.max(1, Math.ceil(initialArchive.totalCount / initialArchive.pageSize));
	const normalizedPage = clampPage && requestedPage > totalPages ? totalPages : initialArchive.page;
	const finalArchive =
		normalizedPage === initialArchive.page
			? initialArchive
			: await listSummaries(client, groupId, {
					page: normalizedPage,
					pageSize: initialArchive.pageSize,
					search,
					...(allowPrivate ? { includePrivate: true } : {})
				});

	let openPost = null;
	const normalizedOpenSlug = safeTrim(openSlug);
	if (normalizedOpenSlug) {
		const post = isPublic
			? await getPublicGroupNewsPostBySlug(client, groupId, normalizedOpenSlug)
			: await getGroupNewsPostBySlug(
					client,
					groupId,
					normalizedOpenSlug,
					allowPrivate ? { includePrivate: true } : undefined
				);
		if (post) {
			const profiles = await getGroupNewsProfilesMap(client, [
				post.created_by_user_id,
				post.updated_by_user_id
			]);
			const fullView = await buildGroupNewsView(post, { profiles, basePath });
			openPost = includeRawBody ? fullView : stripRawBodyFromOpenView(fullView);
		}
	}

	return {
		...finalArchive,
		openPost
	};
}
