import { error, fail } from '@sveltejs/kit';
import { enrichLearnArticleCards, getLearnClient, slugifyLearn } from '#lib/server/learn.js';
import {
	applyCategoryOrderUpdate,
	mergeStaticLearnCatalogEntries
} from '#lib/server/learnCatalog.js';
import { sanitizeLearnSearchQuery, searchLearnArticles } from '#lib/server/learnSearch.js';
import { isPlaceholderLearnArticle } from '#lib/server/learnRecommendations.js';

function resolveInitialSubcategory(
	rawSubcategory,
	subcategories = [],
	articles = [],
	canEdit = false
) {
	const normalized = String(rawSubcategory ?? '')
		.trim()
		.toLowerCase();
	if (!normalized || normalized === 'all') return 'all';

	const matchedSub = (subcategories ?? []).find(
		(sub) =>
			String(sub?.slug || '')
				.trim()
				.toLowerCase() === normalized
	);
	if (matchedSub?.slug) return String(matchedSub.slug).trim();

	const knownSlugs = new Set(
		(subcategories ?? [])
			.map((sub) =>
				String(sub?.slug || '')
					.trim()
					.toLowerCase()
			)
			.filter(Boolean)
	);

	if (normalized === 'uncategorized' || normalized === 'general') {
		const hasGeneral = (articles ?? []).some(
			(article) => !String(article?.subcategory_slug || '').trim()
		);
		if (hasGeneral || canEdit || knownSlugs.size > 0) {
			return 'uncategorized';
		}
	}

	if (normalized === 'other-guides') {
		const hasOtherGuides = (articles ?? []).some((article) => {
			const subSlug = String(article?.subcategory_slug || '')
				.trim()
				.toLowerCase();
			return Boolean(subSlug) && !knownSlugs.has(subSlug);
		});
		if (hasOtherGuides) {
			return 'other-guides';
		}
	}

	return 'all';
}

export const load = async ({ params, cookies, url }) => {
	const { user, supabase } = await getLearnClient(cookies);
	const initialQuery = sanitizeLearnSearchQuery(url.searchParams.get('q') ?? '');
	const rawSubcategory = url.searchParams.get('subcategory') ?? '';

	const { data: category, error: categoryError } = await supabase
		.from('learn_categories')
		.select('*')
		.eq('slug', params.slug)
		.maybeSingle();

	if (categoryError) throw categoryError;
	if (!category) {
		throw error(404, 'Category not found.');
	}

	const [
		{ data: subcategories, error: subError },
		{ data: rawArticles, error: artError },
		searchResult
	] = await Promise.all([
		supabase
			.from('learn_subcategories')
			.select('*')
			.eq('category_slug', category.slug)
			.order('sort_order', { ascending: true }),
		supabase
			.from('learn_articles')
			.select(
				'id, title, slug, summary, reader_summary, key_takeaways, category_slug, category_name, subcategory_slug, subcategory_name, sort_order, content_type, import_source_path, updated_at, cover_image_url'
			)
			.eq('category_slug', category.slug)
			.eq('is_published', true)
			.order('sort_order', { ascending: true }),
		initialQuery
			? searchLearnArticles({
					supabase,
					query: initialQuery,
					categorySlug: category.slug,
					limit: 80
				})
			: Promise.resolve(null)
	]);

	if (subError) throw subError;
	if (artError) throw artError;

	const visibleRawArticles = (rawArticles ?? []).filter((row) => !isPlaceholderLearnArticle(row));
	const enriched = await enrichLearnArticleCards(supabase, visibleRawArticles);
	const articles = mergeStaticLearnCatalogEntries(enriched, { categorySlug: category.slug });
	const canEdit = Boolean(user);
	const initialSubcategory = resolveInitialSubcategory(
		rawSubcategory,
		subcategories ?? [],
		articles,
		canEdit
	);

	return {
		currentUser: user ?? null,
		category,
		subcategories: subcategories ?? [],
		articles,
		initialQuery,
		initialSubcategory,
		initialSearchResults: searchResult ? searchResult.articles : null,
		canEdit
	};
};

export const actions = {
	createSubcategory: async ({ request, cookies, params }) => {
		const { user, supabase } = await getLearnClient(cookies);
		if (!user) return fail(401, { error: 'Authentication required' });

		const formData = await request.formData();
		const name = String(formData.get('name') || '').trim();
		if (!name) return fail(400, { error: 'Name is required' });

		const slug = slugifyLearn(name);

		const { error: insertError } = await supabase.from('learn_subcategories').insert({
			slug,
			category_slug: params.slug,
			name,
			sort_order: 999
		});

		if (insertError) {
			return fail(400, { error: insertError.message });
		}
		return { success: true };
	},
	updateOrder: async ({ request, cookies, params }) => {
		const { user, supabase } = await getLearnClient(cookies);
		if (!user) return fail(401, { error: 'Authentication required' });

		const formData = await request.formData();
		return applyCategoryOrderUpdate({
			supabase,
			categorySlug: params.slug,
			formData
		});
	},
	deleteSubcategory: async ({ request, cookies }) => {
		const { user, supabase } = await getLearnClient(cookies);
		if (!user) return fail(401, { error: 'Authentication required' });

		const formData = await request.formData();
		const slug = String(formData.get('slug') || '').trim();
		if (!slug) return fail(400, { error: 'Slug is required' });

		// Safety check: refuse if there are still articles in this subcategory
		const { count, error: countError } = await supabase
			.from('learn_articles')
			.select('id', { count: 'exact', head: true })
			.eq('subcategory_slug', slug);
		if (countError) return fail(500, { error: countError.message });
		if (/** @type {any} */ (count) > 0)
			return fail(400, { error: 'Cannot delete a subcategory that still has articles.' });

		const { error: deleteError } = await supabase
			.from('learn_subcategories')
			.delete()
			.eq('slug', slug);
		if (deleteError) return fail(500, { error: deleteError.message });

		return { success: true };
	}
};
