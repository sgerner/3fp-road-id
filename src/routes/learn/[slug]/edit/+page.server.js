import { fail, redirect } from '@sveltejs/kit';
import {
	getLearnArticleBySlug,
	getLearnClient,
	listLearnAssetsForArticle,
	requireLearnUser,
	learnFormDataValues,
	syncLearnArticleAssets,
	syncLearnCoverAsset
} from '#lib/server/learn.js';
import { sanitizeAltText } from '#lib/learn/altText.js';
import {
	isProtectedLearnCatalogArticle,
	isProtectedLearnCatalogSlug,
	isSafePassingLawsCatalogArticle,
	redirectIfProtectedLearnSlug,
	SAFE_PASSING_LAWS_SLUG,
	SAFETY_REPORT_SLUG
} from '#lib/server/learnCatalog.js';
import { loadLearnEditorOptions, prepareLearnArticleSave } from '#lib/server/learnEditor.js';
import { syncLearnArticleChunks } from '#lib/server/learnDiscovery.js';

export const load = async ({ params, url, cookies }) => {
	redirectIfProtectedLearnSlug(params.slug);

	const { user, supabase } = await getLearnClient(cookies);
	if (!user) {
		throw redirect(
			303,
			`/learn/${params.slug}?auth=required&returnTo=${encodeURIComponent(url.pathname)}`
		);
	}

	const article = await getLearnArticleBySlug(supabase, params.slug);
	if (!article) {
		throw redirect(303, '/learn');
	}
	if (isProtectedLearnCatalogArticle(article)) {
		throw redirect(
			303,
			`/learn/${isSafePassingLawsCatalogArticle(article) ? SAFE_PASSING_LAWS_SLUG : SAFETY_REPORT_SLUG}`
		);
	}

	const fromRevisionId = url.searchParams.get('fromRevision');
	let revision = null;

	if (fromRevisionId) {
		const { data } = await supabase
			.from('learn_article_revisions')
			.select('*')
			.eq('article_id', article.id)
			.eq('id', fromRevisionId)
			.maybeSingle();
		revision = data ?? null;
	}

	const source = revision || article;

	const [editorOptions, articleAssets] = await Promise.all([
		loadLearnEditorOptions(supabase, user.id),
		listLearnAssetsForArticle(supabase, article.id)
	]);

	const matchingCoverAsset = source.cover_image_url
		? [...articleAssets, ...(editorOptions.recentAssets ?? [])].find(
				(asset) => asset?.public_url === source.cover_image_url && asset?.alt_text
			)
		: null;
	const initialCoverAlt = matchingCoverAsset
		? sanitizeAltText(matchingCoverAsset.alt_text, {
				fileName: matchingCoverAsset.file_name || '',
				imageUrl: source.cover_image_url || ''
			})
		: '';

	return {
		currentUser: user,
		...editorOptions,
		articleAssets,
		article: {
			id: article.id,
			slug: article.slug,
			title: article.title,
			category_slug: article.category_slug,
			category_name: article.category_name
		},
		initialValues: {
			title: source.title,
			slug: source.slug,
			summary: source.summary || '',
			bodyMarkdown: source.body_markdown,
			editorMode: source.editor_mode,
			categoryName: source.category_name,
			subcategorySlug: source.subcategory_slug || '',
			coverImageUrl: source.cover_image_url || '',
			coverImageAlt: initialCoverAlt,
			linkedAssetIds: '[]'
		}
	};
};

export const actions = {
	default: async (event) => {
		const { request, cookies, params } = event;
		let values = null;
		try {
			if (isProtectedLearnCatalogSlug(params.slug)) {
				return fail(403, {
					error:
						params.slug.trim().toLowerCase() === SAFE_PASSING_LAWS_SLUG
							? 'State Safe-Passing Laws is managed from its authoritative statutory dataset and cannot be overwritten in the wiki editor.'
							: 'Safer Cycling, Better Messages is managed from its authoritative report source and cannot be overwritten in the wiki editor.'
				});
			}

			const { user, supabase } = await requireLearnUser(cookies);
			const article = await getLearnArticleBySlug(supabase, params.slug);
			if (!article) {
				throw redirect(303, '/learn');
			}
			if (isProtectedLearnCatalogArticle(article)) {
				return fail(403, {
					error: isSafePassingLawsCatalogArticle(article)
						? 'State Safe-Passing Laws is managed from its authoritative statutory dataset and cannot be overwritten in the wiki editor.'
						: 'Safer Cycling, Better Messages is managed from its authoritative report source and cannot be overwritten in the wiki editor.'
				});
			}

			const formData = await request.formData();
			values = learnFormDataValues(formData);
			const { record, chunks } = await prepareLearnArticleSave(event, {
				supabase,
				user,
				formData,
				articleId: article.id,
				existingArticle: article
			});

			const { data, error: updateError } = await supabase
				.from('learn_articles')
				.update({
					...record,
					updated_by_user_id: user.id
				})
				.eq('id', article.id)
				.select('id,slug')
				.single();

			if (updateError) {
				return fail(400, {
					error: updateError.message,
					values
				});
			}

			if (record.cover_image_url) {
				await syncLearnCoverAsset(supabase, {
					articleId: data.id,
					coverImageUrl: record.cover_image_url,
					coverImageAlt: values.coverImageAlt,
					user
				});
			}

			await syncLearnArticleAssets(supabase, {
				articleId: data.id,
				assetIds: values.linkedAssetIds,
				bodyMarkdown: record.body_markdown,
				coverImageUrl: record.cover_image_url || '',
				user
			});

			await syncLearnArticleChunks(supabase, {
				articleId: data.id,
				chunks,
				userId: user.id
			});

			throw redirect(303, `/learn/${data.slug}`);
		} catch (actionError) {
			if (actionError?.status === 303) throw actionError;

			return fail(actionError?.status || 400, {
				error: actionError?.body?.message || actionError?.message || 'Unable to update article.',
				...(values ? { values } : {})
			});
		}
	}
};
