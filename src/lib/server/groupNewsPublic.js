import { buildGroupNewsPreviewText, stripGroupNewsMarkdown } from '#lib/groups/newsPreview.js';

export { buildGroupNewsPreviewText, stripGroupNewsMarkdown };

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

const PUBLIC_GROUP_NEWS_GROUP_FIELD_LIST = [
	'id',
	'slug',
	'microsite_slug',
	'name',
	'tagline',
	'description',
	'logo_url',
	'cover_photo_url',
	'is_published'
];

const PUBLIC_GROUP_NEWS_SUMMARY_FIELD_LIST = [
	'id',
	'group_id',
	'created_by_user_id',
	'updated_by_user_id',
	'title',
	'slug',
	'summary',
	'published_at',
	'created_at',
	'updated_at',
	'source_url',
	'source_name',
	'source_published_at',
	'cover_image_url'
];

const PUBLIC_GROUP_NEWS_POST_FIELD_LIST = [
	...PUBLIC_GROUP_NEWS_SUMMARY_FIELD_LIST,
	'body_markdown'
];

const PUBLIC_GROUP_NEWS_PROFILE_FIELD_LIST = ['user_id', 'full_name', 'avatar_url'];

export const PUBLIC_GROUP_NEWS_GROUP_COLUMNS = PUBLIC_GROUP_NEWS_GROUP_FIELD_LIST.join(',');
export const PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS = PUBLIC_GROUP_NEWS_SUMMARY_FIELD_LIST.join(',');
export const PUBLIC_GROUP_NEWS_POST_COLUMNS = PUBLIC_GROUP_NEWS_POST_FIELD_LIST.join(',');
export const PUBLIC_GROUP_NEWS_PROFILE_COLUMNS = PUBLIC_GROUP_NEWS_PROFILE_FIELD_LIST.join(',');

/**
 * @param {any} row
 * @param {string[]} keys
 * @returns {Record<string, any> | null}
 */
function pickFields(row, keys) {
	if (!row || typeof row !== 'object') return null;
	return Object.fromEntries(
		keys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]])
	);
}

export function normalizeGroupNewsSearch(value) {
	const normalized = safeTrim(value)
		.replace(/[\u2018\u2019\u02bc]/g, "'")
		.replace(/[\u2010-\u2015]/g, '-')
		.replace(/[^a-z0-9'-]+/gi, ' ')
		.split(/\s+/)
		.map((token) =>
			token
				.replace(/^['-]+|['-]+$/g, '')
				.replace(/'{2,}/g, "'")
				.replace(/-{2,}/g, '-')
		)
		.filter(Boolean)
		.join(' ');
	return normalized.slice(0, 80).replace(/['-\s]+$/g, '');
}

/**
 * @param {any} value
 * @returns {string[]}
 */
export function tokenizeGroupNewsSearch(value) {
	const normalized = normalizeGroupNewsSearch(value);
	if (!normalized) return [];
	return Array.from(new Set(normalized.split(/\s+/).filter(Boolean))).slice(0, 6);
}

/**
 * @param {any} query
 * @param {string} normalizedSearch
 */
export function applyGroupNewsSearchFilter(query, normalizedSearch) {
	const tokens = tokenizeGroupNewsSearch(normalizedSearch);
	if (!tokens.length || typeof query?.or !== 'function') return query;
	let nextQuery = query;
	for (const token of tokens) {
		const pattern = `%${token}%`;
		const clauses = [
			`title.ilike.${pattern}`,
			`summary.ilike.${pattern}`,
			`slug.ilike.${pattern}`,
			`body_markdown.ilike.${pattern}`
		];
		if (token.includes("'")) {
			const curlyPattern = `%${token.replace(/'/g, '\u2019')}%`;
			const slugPattern = `%${token.replace(/'/g, '')}%`;
			clauses.push(
				`title.ilike.${curlyPattern}`,
				`summary.ilike.${curlyPattern}`,
				`body_markdown.ilike.${curlyPattern}`
			);
			if (slugPattern !== '%%') {
				clauses.push(`slug.ilike.${slugPattern}`);
			}
		}
		nextQuery = nextQuery.or(clauses.join(','));
	}
	return nextQuery;
}

export async function getPublicGroupBySlug(serviceSupabase, slug) {
	const normalizedSlug = safeTrim(slug);
	if (!serviceSupabase || !normalizedSlug) return null;

	const { data, error: queryError } = await serviceSupabase
		.from('groups')
		.select(PUBLIC_GROUP_NEWS_GROUP_COLUMNS)
		.eq('slug', normalizedSlug)
		.eq('is_published', true)
		.maybeSingle();

	if (queryError) throw queryError;
	if (!data || data.is_published !== true) return null;

	return pickFields(data, PUBLIC_GROUP_NEWS_GROUP_FIELD_LIST);
}

async function isPublishedPublicGroup(serviceSupabase, groupId) {
	const normalizedGroupId = safeTrim(groupId);
	if (!serviceSupabase || !normalizedGroupId) return false;

	const { data, error: queryError } = await serviceSupabase
		.from('groups')
		.select('id,is_published')
		.eq('id', normalizedGroupId)
		.eq('is_published', true)
		.maybeSingle();

	if (queryError) throw queryError;
	return Boolean(data?.id && data.is_published === true);
}

/**
 * @param {any} serviceSupabase
 * @param {any} groupId
 * @param {{ limit?: number | null }} [options]
 */
export async function listPublicGroupNewsPosts(serviceSupabase, groupId, { limit = null } = {}) {
	const normalizedGroupId = safeTrim(groupId);
	if (!serviceSupabase || !normalizedGroupId) return [];

	const groupPublished = await isPublishedPublicGroup(serviceSupabase, normalizedGroupId);
	if (!groupPublished) return [];

	let query = serviceSupabase
		.from('group_news_posts')
		.select(PUBLIC_GROUP_NEWS_POST_COLUMNS)
		.eq('group_id', normalizedGroupId)
		.not('published_at', 'is', null)
		.eq('is_private', false)
		.order('published_at', { ascending: false, nullsFirst: false })
		.order('created_at', { ascending: false });

	if (typeof limit === 'number' && limit > 0) {
		query = query.limit(limit);
	}

	const { data, error: queryError } = await query;
	if (queryError) throw queryError;

	return (data ?? [])
		.filter((post) => Boolean(post?.published_at) && post?.is_private !== true)
		.map((post) => {
			const projected = pickFields(post, PUBLIC_GROUP_NEWS_POST_FIELD_LIST);
			return {
				...projected,
				preview_text: buildGroupNewsPreviewText(projected)
			};
		});
}

/**
 * @param {any} serviceSupabase
 * @param {any} groupId
 * @param {{ page?: number | string, pageSize?: number | string, search?: string }} [options]
 */
export async function listPublicGroupNewsSummaries(
	serviceSupabase,
	groupId,
	{ page = 1, pageSize = 24, search = '' } = {}
) {
	const normalizedGroupId = safeTrim(groupId);
	const normalizedPage = Math.max(1, Number.parseInt(String(page), 10) || 1);
	const normalizedPageSize = Math.min(48, Math.max(6, Number.parseInt(String(pageSize), 10) || 24));
	const normalizedSearch = normalizeGroupNewsSearch(search);

	if (!serviceSupabase || !normalizedGroupId) {
		return {
			posts: [],
			totalCount: 0,
			page: normalizedPage,
			pageSize: normalizedPageSize,
			search: normalizedSearch
		};
	}

	const groupPublished = await isPublishedPublicGroup(serviceSupabase, normalizedGroupId);
	if (!groupPublished) {
		return {
			posts: [],
			totalCount: 0,
			page: normalizedPage,
			pageSize: normalizedPageSize,
			search: normalizedSearch
		};
	}

	const offset = (normalizedPage - 1) * normalizedPageSize;
	let query = serviceSupabase
		.from('group_news_posts')
		.select(PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS, { count: 'exact' })
		.eq('group_id', normalizedGroupId)
		.not('published_at', 'is', null)
		.eq('is_private', false)
		.order('published_at', { ascending: false, nullsFirst: false })
		.order('created_at', { ascending: false })
		.range(offset, offset + normalizedPageSize - 1);

	if (normalizedSearch) {
		query = applyGroupNewsSearchFilter(query, normalizedSearch);
	}

	const { data, count, error: queryError } = await query;
	if (queryError) throw queryError;

	const posts = (data ?? [])
		.filter((post) => Boolean(post?.published_at) && post?.is_private !== true)
		.map((post) => {
			const projected = pickFields(post, PUBLIC_GROUP_NEWS_SUMMARY_FIELD_LIST);
			return {
				...projected,
				preview_text:
					buildGroupNewsPreviewText(projected) || 'Open to read the full update from the archive.'
			};
		});

	return {
		posts,
		totalCount: Number(count || 0),
		page: normalizedPage,
		pageSize: normalizedPageSize,
		search: normalizedSearch
	};
}

/**
 * @param {any} serviceSupabase
 * @param {any} groupId
 * @param {any} newsSlug
 * @returns {Promise<Record<string, any> | null>}
 */
export async function getPublicGroupNewsPostBySlug(serviceSupabase, groupId, newsSlug) {
	const normalizedGroupId = safeTrim(groupId);
	const normalizedSlug = safeTrim(newsSlug);
	if (!serviceSupabase || !normalizedGroupId || !normalizedSlug) return null;

	const groupPublished = await isPublishedPublicGroup(serviceSupabase, normalizedGroupId);
	if (!groupPublished) return null;

	const { data, error: queryError } = await serviceSupabase
		.from('group_news_posts')
		.select(PUBLIC_GROUP_NEWS_POST_COLUMNS)
		.eq('group_id', normalizedGroupId)
		.eq('slug', normalizedSlug)
		.not('published_at', 'is', null)
		.eq('is_private', false)
		.maybeSingle();

	if (queryError) throw queryError;
	if (!data || !data.published_at || data.is_private === true) return null;

	const projected = pickFields(data, PUBLIC_GROUP_NEWS_POST_FIELD_LIST);
	if (!projected) return null;
	return {
		...projected,
		is_published: true,
		preview_text: buildGroupNewsPreviewText(projected)
	};
}

export async function getGroupNewsProfilesMap(supabase, userIds) {
	const uniqueIds = Array.from(new Set((userIds || []).filter(Boolean)));
	if (!supabase || !uniqueIds.length) return new Map();

	const { data, error: queryError } = await supabase
		.from('public_profiles')
		.select(PUBLIC_GROUP_NEWS_PROFILE_COLUMNS)
		.in('user_id', uniqueIds);

	if (queryError) throw queryError;
	return new Map(
		(data ?? [])
			.filter((profile) => Boolean(profile?.user_id))
			.map((profile) => [
				profile.user_id,
				pickFields(profile, PUBLIC_GROUP_NEWS_PROFILE_FIELD_LIST)
			])
	);
}
