import { error } from '@sveltejs/kit';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient.js';
import { resolveVerifiedSession } from '#lib/server/session.js';
import {
	extractMarkdownHeadings,
	renderLearnMarkdown,
	splitMarkdownIntoSections
} from '#lib/learn/markdown.js';
import { sanitizeAltText } from '#lib/learn/altText.js';
import {
	estimateReadMinutes,
	generateLearnReadingAid,
	stripWikiDirectives
} from '#lib/learn/readingAid.js';
import { canManageLearnAsset, isLearnAdminUser } from '#lib/server/learnAiCore.js';
import {
	enrichLearnArticleCards,
	ensureUniqueLearnSlug,
	mergeSafetyReportIntoCatalog,
	normalizeLearnPayload,
	slugifyLearn
} from '#lib/server/learnCatalog.js';
import { isPlaceholderLearnArticle } from '#lib/server/learnRecommendations.js';

export {
	canManageLearnAsset,
	enrichLearnArticleCards,
	ensureUniqueLearnSlug,
	normalizeLearnPayload,
	slugifyLearn
};
export const isLearnAdmin = isLearnAdminUser;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export async function getLearnClient(cookies) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	return {
		user,
		supabase: createRequestSupabaseClient(accessToken)
	};
}

export function getLearnServiceClient() {
	const service = createServiceSupabaseClient();
	if (!service) {
		throw error(500, 'Supabase service role is not configured.');
	}
	return service;
}

export async function requireLearnUser(cookies) {
	const { user, supabase } = await getLearnClient(cookies);
	if (!user?.id) {
		throw error(401, 'Authentication required.');
	}
	return { user, supabase };
}

export function learnFormDataValues(formData) {
	const value = (key, limit = 80_000) => {
		const raw = formData.get(key);
		return typeof raw === 'string' ? raw.slice(0, limit) : '';
	};
	return {
		title: value('title', 300),
		slug: value('slug', 180),
		summary: value('summary', 1000),
		bodyMarkdown: value('bodyMarkdown'),
		editorMode: value('editorMode', 30) || 'wysiwyg',
		categoryName: value('categoryName', 120),
		subcategorySlug: value('subcategorySlug', 180),
		coverImageUrl: value('coverImageUrl', 2000),
		coverImageAlt: value('coverImageAlt', 150)
	};
}

export async function listPublishedLearnArticles(supabase) {
	const { data, error: queryError } = await supabase
		.from('learn_articles')
		.select(
			'id, title, slug, summary, reader_summary, key_takeaways, category_slug, category_name, subcategory_slug, subcategory_name, sort_order, content_type, import_source_path, cover_image_url, updated_at, created_at, created_by_user_id, updated_by_user_id, last_revision_number'
		)
		.eq('is_published', true)
		.order('updated_at', { ascending: false });

	if (queryError) throw queryError;
	const visibleRows = (data ?? []).filter((row) => !isPlaceholderLearnArticle(row));
	const enriched = await enrichLearnArticleCards(supabase, visibleRows);
	return mergeSafetyReportIntoCatalog(enriched);
}

export async function getLearnArticleBySlug(supabase, slug) {
	const { data, error: queryError } = await supabase
		.from('learn_articles')
		.select('*')
		.eq('slug', slug)
		.maybeSingle();

	if (queryError) throw queryError;
	return data;
}

export async function getLearnProfilesMap(supabase, userIds) {
	const uniqueIds = Array.from(new Set((userIds || []).filter(Boolean)));
	if (!uniqueIds.length) return new Map();

	const { data, error: queryError } = await supabase
		.from('public_profiles')
		.select('user_id, full_name, avatar_url')
		.in('user_id', uniqueIds);

	if (queryError) throw queryError;
	return new Map((data ?? []).map((profile) => [profile.user_id, profile]));
}

/**
 * @param {string} rawPathOrUrl
 * @returns {string}
 */
function deriveLearnAssetFileName(rawPathOrUrl) {
	const cleaned = safeTrim(rawPathOrUrl).split(/[?#]/, 1)[0] || '';
	if (!cleaned) return '';
	const lastSegment = cleaned.split('/').filter(Boolean).pop() || '';
	if (!lastSegment) return '';
	try {
		return safeTrim(decodeURIComponent(lastSegment));
	} catch {
		return safeTrim(lastSegment);
	}
}

/**
 * @param {any} asset
 */
export function normalizeLearnAssetRecord(asset) {
	if (!asset || typeof asset !== 'object') return null;
	const hasJoinedAsset = Object.prototype.hasOwnProperty.call(asset, 'asset');
	if (hasJoinedAsset && (!asset.asset || typeof asset.asset !== 'object')) {
		return null;
	}
	const base = hasJoinedAsset ? { ...asset.asset } : { ...asset };
	const publicUrl = safeTrim(base.public_url);
	if (!publicUrl) return null;
	const fileName =
		safeTrim(base.file_name) ||
		deriveLearnAssetFileName(base.object_path || base.source_path || publicUrl);
	if (!fileName) return null;

	return {
		...base,
		public_url: publicUrl,
		file_name: fileName,
		link_id: asset.id ?? null,
		usage_kind: asset.usage_kind ?? 'attachment',
		sort_order: asset.sort_order ?? 0,
		linked_at: asset.created_at ?? base.created_at ?? null
	};
}

/**
 * @param {any} supabase
 * @param {string | null | undefined} articleId
 * @param {{ serviceSupabase?: any, getServiceClient?: (() => any) | null }} [options]
 */
export async function listLearnAssetsForArticle(
	supabase,
	articleId,
	{ serviceSupabase = undefined, getServiceClient = null } = {}
) {
	if (!supabase || !articleId) return [];

	const { data: visibleArticle, error: visibilityError } = await supabase
		.from('learn_articles')
		.select('id')
		.eq('id', articleId)
		.maybeSingle();

	if (visibilityError) throw visibilityError;
	if (!visibleArticle?.id) return [];

	let reader = serviceSupabase ?? null;
	if (!reader) {
		if (typeof getServiceClient === 'function') {
			reader = getServiceClient();
		} else if (createServiceSupabaseClient()) {
			reader = getLearnServiceClient();
		} else {
			reader = supabase;
		}
	}

	const { data, error: queryError } = await reader
		.from('learn_article_asset_links')
		.select('id, usage_kind, sort_order, created_at, asset:learn_assets(*)')
		.eq('article_id', visibleArticle.id)
		.order('sort_order', { ascending: true })
		.order('created_at', { ascending: true });

	if (queryError) throw queryError;
	return (data ?? []).map(normalizeLearnAssetRecord).filter(Boolean);
}

export async function listLearnRecentAssets(
	supabase,
	{ uploadedByUserId = null, limit = 18 } = {}
) {
	let query = supabase
		.from('learn_assets')
		.select('*')
		.order('created_at', { ascending: false })
		.limit(limit);

	if (uploadedByUserId) {
		query = query.eq('uploaded_by_user_id', uploadedByUserId);
	}

	const { data, error: queryError } = await query;
	if (queryError) throw queryError;
	return (data ?? []).map(normalizeLearnAssetRecord).filter(Boolean);
}

/**
 * @param {any} supabase
 * @param {object} [options]
 * @param {string} [options.articleId]
 * @param {string} [options.coverImageUrl]
 * @param {string} [options.coverImageAlt]
 * @param {any} [options.user]
 */
export async function syncLearnCoverAsset(
	supabase,
	{ articleId = '', coverImageUrl = '', coverImageAlt = '', user = null } = {}
) {
	const cleanUrl = safeTrim(coverImageUrl);
	if (!supabase || !articleId || !cleanUrl || !user?.id) return;

	const sanitizedCoverAlt = coverImageAlt
		? sanitizeAltText(coverImageAlt, { imageUrl: cleanUrl })
		: '';

	try {
		const { data: coverAsset } = await supabase
			.from('learn_assets')
			.select('id, uploaded_by_user_id, file_name')
			.eq('public_url', cleanUrl)
			.maybeSingle();

		if (!coverAsset) return;

		const isOwner = coverAsset.uploaded_by_user_id === user.id;
		const isAdmin = isOwner ? false : await isLearnAdminUser(supabase, user.id);
		if (canManageLearnAsset(coverAsset, user, { isAdmin })) {
			await supabase
				.from('learn_assets')
				.update({
					...(sanitizedCoverAlt ? { alt_text: sanitizedCoverAlt } : {}),
					article_id: articleId
				})
				.eq('id', coverAsset.id);
		}

		await supabase.from('learn_article_asset_links').upsert(
			{
				article_id: articleId,
				asset_id: coverAsset.id,
				created_by_user_id: user.id,
				usage_kind: 'cover'
			},
			{ onConflict: 'article_id,asset_id' }
		);
	} catch {
		// Non-fatal cover metadata and link sync.
	}
}

/**
 * @param {any} article
 * @param {object} [options]
 * @param {any[]} [options.revisions]
 * @param {any[]} [options.comments]
 * @param {any[]} [options.assets]
 * @param {Map<any, any>} [options.profiles]
 */
export async function buildLearnArticleView(
	article,
	{ revisions = [], comments = [], assets = [], profiles = new Map() } = {}
) {
	const headings = extractMarkdownHeadings(article?.body_markdown || '');
	const { introMarkdown, sections } = splitMarkdownIntoSections(article?.body_markdown || '');
	const introHtml = introMarkdown ? await renderLearnMarkdown(introMarkdown, { headings }) : '';
	const bodyHtml = await renderLearnMarkdown(article?.body_markdown || '', { headings });
	const renderedSections = await Promise.all(
		sections.map(async (section) => {
			const sectionHeadings = extractMarkdownHeadings(section.markdown);
			const wordCount = section.markdown.split(/\s+/).filter(Boolean).length;
			return {
				...section,
				headings: sectionHeadings,
				html: await renderLearnMarkdown(section.markdown, { headings: sectionHeadings }),
				isCollapsible: wordCount > 180,
				wordCount
			};
		})
	);
	const readingAid = generateLearnReadingAid({
		title: article?.title,
		summary: article?.summary,
		markdown: article?.body_markdown
	});

	const matchingCoverAsset = article?.cover_image_url
		? (assets || []).find((asset) => asset?.public_url === article.cover_image_url)
		: null;
	const coverImageAlt =
		sanitizeAltText(matchingCoverAsset?.alt_text || '', {
			fileName: matchingCoverAsset?.file_name || '',
			imageUrl: article?.cover_image_url || ''
		}) || safeTrim(article?.title);

	return {
		...article,
		coverImageAlt,
		bodyHtml,
		introHtml,
		headings,
		sections: renderedSections,
		hasStructuredSections: renderedSections.length > 0,
		readerSummary: stripWikiDirectives(article?.reader_summary || readingAid.readerSummary),
		keyTakeaways: (Array.isArray(article?.key_takeaways) && article.key_takeaways.length
			? article.key_takeaways
			: readingAid.keyTakeaways
		)
			.map((item) => stripWikiDirectives(item))
			.filter(Boolean),
		estimatedReadMinutes: estimateReadMinutes(article?.body_markdown || ''),
		authorProfile: profiles.get(article?.created_by_user_id) ?? null,
		editorProfile: profiles.get(article?.updated_by_user_id) ?? null,
		revisions: await Promise.all(
			(revisions || []).map(async (revision) => ({
				...revision,
				authorProfile: profiles.get(revision.created_by_user_id) ?? null,
				bodyHtml: await renderLearnMarkdown(revision.body_markdown || '')
			}))
		),
		comments: await Promise.all(
			(comments || []).map(async (comment) => ({
				...comment,
				authorProfile: profiles.get(comment.author_user_id) ?? null,
				bodyHtml: await renderLearnMarkdown(comment.body_markdown || '')
			}))
		),
		assets: (assets || []).map((asset) => ({
			...asset,
			uploadedByProfile: profiles.get(asset.uploaded_by_user_id) ?? null
		}))
	};
}
