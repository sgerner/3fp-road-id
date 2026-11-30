import { fail, redirect } from '@sveltejs/kit';
import {
	getLearnClient,
	requireLearnUser,
	learnFormDataValues,
	slugifyLearn,
	syncLearnArticleAssets,
	syncLearnCoverAsset
} from '#lib/server/learn';
import { loadLearnEditorOptions, prepareLearnArticleSave } from '#lib/server/learnEditor';
import { syncLearnArticleChunks } from '#lib/server/learnDiscovery';

export const load = async ({ cookies, url }) => {
	const { user, supabase } = await getLearnClient(cookies);
	if (!user) {
		const returnTo = `${url.pathname}${url.search}`;
		throw redirect(303, `/learn?auth=required&returnTo=${encodeURIComponent(returnTo)}`);
	}

	const editorOptions = await loadLearnEditorOptions(supabase, user.id);
	const requestedCategory = (url.searchParams.get('category') ?? '').trim();
	const requestedCategorySlug = slugifyLearn(requestedCategory);
	const matchedCategory = requestedCategory
		? ((editorOptions.categories ?? []).find(
				(cat) =>
					cat.slug.toLowerCase() === requestedCategory.toLowerCase() ||
					cat.slug.toLowerCase() === requestedCategorySlug ||
					cat.name.toLowerCase() === requestedCategory.toLowerCase()
			) ?? null)
		: null;

	return {
		currentUser: user,
		...editorOptions,
		category: matchedCategory,
		initialValues: {
			title: '',
			slug: '',
			summary: '',
			bodyMarkdown: '',
			editorMode: 'wysiwyg',
			categoryName: matchedCategory?.name || editorOptions.categories?.[0]?.name || 'General',
			subcategorySlug: '',
			coverImageUrl: '',
			coverImageAlt: '',
			linkedAssetIds: '[]'
		}
	};
};

export const actions = {
	default: async (event) => {
		const { request, cookies } = event;
		let values = null;
		try {
			const { user, supabase } = await requireLearnUser(cookies);
			const formData = await request.formData();
			values = learnFormDataValues(formData);
			const { record, chunks } = await prepareLearnArticleSave(event, { supabase, user, formData });

			const { data, error: insertError } = await supabase
				.from('learn_articles')
				.insert({
					...record,
					created_by_user_id: user.id,
					updated_by_user_id: user.id,
					is_published: true
				})
				.select('id,slug')
				.single();

			if (insertError) {
				return fail(400, {
					error: insertError.message,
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
				error: actionError?.body?.message || actionError?.message || 'Unable to create article.',
				...(values ? { values } : {})
			});
		}
	}
};
