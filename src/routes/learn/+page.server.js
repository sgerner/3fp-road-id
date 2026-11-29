import report from '#lib/content/safetyReport.json';
import {
	getLearnClient,
	getLearnProfilesMap,
	listPublishedLearnArticles
} from '#lib/server/learn.js';
import { sanitizeLearnSearchQuery, searchLearnArticles } from '#lib/server/learnSearch.js';

export const load = async ({ cookies, url }) => {
	const { user, supabase } = await getLearnClient(cookies);
	const initialQuery = sanitizeLearnSearchQuery(
		url.searchParams.get('q') ?? url.searchParams.get('search') ?? ''
	);
	const initialCategory = (url.searchParams.get('category') ?? '').trim();

	const [articles, searchResult] = await Promise.all([
		listPublishedLearnArticles(supabase),
		initialQuery ? searchLearnArticles({ supabase, query: initialQuery }) : Promise.resolve(null)
	]);

	const profileUserIds = [
		...articles.flatMap((article) => [article.created_by_user_id, article.updated_by_user_id]),
		...(searchResult?.articles ?? []).flatMap((article) => [
			article.created_by_user_id,
			article.updated_by_user_id
		])
	];
	const profiles = await getLearnProfilesMap(supabase, profileUserIds);

	const attachProfiles = (article) => ({
		...article,
		authorProfile: profiles.get(article.created_by_user_id) ?? null,
		editorProfile: profiles.get(article.updated_by_user_id) ?? null
	});

	return {
		currentUser: user ?? null,
		featuredReport: {
			sourceCount: report.sources.length,
			stepCount: report.quickGuide.steps.length,
			templateCount: report.meta.campaignTemplateCount,
			quickPdfUrl: report.meta.quickPdfUrl,
			posters: [
				report.campaignGallery.find((i) => i.id === '01-give-people-space-poster-v9-page-01'),
				report.campaignGallery.find(
					(i) => i.campaign === '03-a-person-on-a-bike' && i.kind === 'poster'
				),
				report.campaignGallery.find(
					(i) => i.campaign === '05-light-the-ride' && i.kind === 'poster'
				)
			].flatMap((poster) => (poster ? [{ id: poster.id, src: poster.src, alt: poster.alt }] : []))
		},
		initialQuery,
		initialCategory: initialCategory || 'all',
		initialSearchResults: searchResult ? searchResult.articles.map(attachProfiles) : null,
		articles: articles.map(attachProfiles)
	};
};
