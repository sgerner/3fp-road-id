import {
	getAiConfigurationError,
	isAiModelConfigured,
	requireAiModel
} from '#lib/server/ai/models.js';
import { extractMarkdownHeadings } from '#lib/learn/markdown.js';
import { buildLearnCardExcerpt, generateLearnReadingAid } from '#lib/learn/readingAid.js';
import { resolveLearnSectionHref } from '#lib/learn/sectionTargets.js';
import { buildHybridArticleCandidates } from '#lib/server/learnRecommendations.js';
import { extractMatchedSnippet } from '#lib/server/learnSearch.js';
import { fetchPublicHttp, readResponseBuffer } from '#lib/server/security.js';
import {
	buildLearnArticleQuestionPrompt,
	buildLearnNavigationExplanationPrompt,
	buildLearnNavigationIntentPrompt,
	buildLearnTakeawaysPrompt,
	buildLearnWritingPrompt,
	cleanLearnAiString,
	executeLearnJsonRequest,
	executeLearnMultimodalAltRequest,
	extractMarkdownImages,
	generateReadingAidWithFallback,
	LEARN_AI_READER_REASONING_EFFORT,
	LEARN_AI_SOURCE_LIMIT,
	normalizeLearnAiTakeaways,
	normalizeLearnAiTextResult,
	rankLearnNavigationCandidates,
	resolveLearnActionReasoningEffort,
	runLearnMarkdownAltAudit,
	sanitizeAltText
} from './learnAiCore.js';

const TAKEAWAYS_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['summary', 'takeaways'],
	properties: {
		summary: { type: 'string' },
		takeaways: { type: 'array', items: { type: 'string' } }
	}
};
const NAVIGATION_INTENT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['search_query'],
	properties: { search_query: { type: 'string' } }
};
const TEXT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['text'],
	properties: { text: { type: 'string' } }
};

const MAX_AUDIT_IMAGES = 24;
const MAX_AUDIT_IMAGE_BYTES = 8 * 1024 * 1024;
const AUDIT_CONCURRENCY = 3;

const cleanText = cleanLearnAiString;

async function generateJson(
	prompt,
	schema,
	schemaName,
	{ reasoningEffort = LEARN_AI_READER_REASONING_EFFORT } = {}
) {
	if (!isAiModelConfigured('structured_text')) {
		/** @type {Error & { code?: string }} */
		const error = new Error(
			getAiConfigurationError('structured_text') || 'AI model is not configured.'
		);
		error.code = 'AI_UNAVAILABLE';
		throw error;
	}
	const { client, model } = requireAiModel('structured_text');
	return executeLearnJsonRequest({
		client,
		model,
		prompt,
		schema,
		schemaName,
		reasoningEffort,
		timeoutMs: 30_000
	});
}

/**
 * @param {object} [options]
 * @param {boolean} [options.hasImage]
 * @param {{ client: any, model: any } | null} [options.clientOverride]
 */
function resolveMultimodalClient({ hasImage = true, clientOverride = null } = {}) {
	if (clientOverride?.client && clientOverride?.model) {
		return clientOverride;
	}
	const profileName = hasImage
		? 'multimodal_structured'
		: isAiModelConfigured('multimodal_structured')
			? 'multimodal_structured'
			: 'structured_text';
	if (!isAiModelConfigured(profileName)) {
		/** @type {Error & { code?: string }} */
		const error = new Error(getAiConfigurationError(profileName) || 'AI model is not configured.');
		error.code = 'AI_UNAVAILABLE';
		throw error;
	}
	return requireAiModel(profileName);
}

/**
 * @param {object} [options]
 * @param {Uint8Array | Buffer | null} [options.imageBuffer]
 * @param {string} [options.imageBase64]
 * @param {string} [options.mimeType]
 * @param {string} [options.fileName]
 * @param {string} [options.imageUrl]
 * @param {string} [options.title]
 * @param {string} [options.summary]
 * @param {string} [options.sectionHeading]
 * @param {string[]} [options.headings]
 * @param {string} [options.surroundingContext]
 * @param {string} [options.enclosingLinkUrl]
 * @param {string} [options.enclosingLinkText]
 * @param {boolean} [options.isSoleLinkContent]
 * @param {string} [options.target]
 * @param {Record<string, any> | null} [options.context]
 * @param {number} [options.timeoutMs]
 * @param {{ client: any, model: any } | null} [options.clientOverride]
 */
export async function generateLearnImageAltText({
	imageBuffer = null,
	imageBase64 = '',
	mimeType = 'image/png',
	fileName = '',
	imageUrl = '',
	title = '',
	summary = '',
	sectionHeading = '',
	headings = [],
	surroundingContext = '',
	enclosingLinkUrl = '',
	enclosingLinkText = '',
	isSoleLinkContent = false,
	target = 'learn',
	context = null,
	timeoutMs = 18_000,
	clientOverride = null
} = {}) {
	const hasImage = Boolean(imageBase64 || (imageBuffer && imageBuffer.byteLength > 0));
	const { client, model } = resolveMultimodalClient({ hasImage, clientOverride });
	return executeLearnMultimodalAltRequest({
		client,
		model,
		imageBuffer,
		imageBase64,
		mimeType,
		fileName,
		imageUrl,
		title,
		summary,
		sectionHeading,
		headings,
		surroundingContext,
		enclosingLinkUrl,
		enclosingLinkText,
		isSoleLinkContent,
		target,
		context,
		timeoutMs
	});
}

/**
 * @param {string} url
 * @param {((url: string) => Promise<any>) | null} [fetchImageImpl]
 */
async function fetchAuditImageBytes(url, fetchImageImpl = null) {
	const cleanUrl = cleanText(url, 2000);
	if (!/^https?:\/\//i.test(cleanUrl)) return null;
	if (typeof fetchImageImpl === 'function') {
		return fetchImageImpl(cleanUrl);
	}
	try {
		const response = await fetchPublicHttp(
			cleanUrl,
			{ headers: { accept: 'image/*' } },
			{ timeoutMs: 8_000, maxRedirects: 2 }
		);
		if (!response?.ok) return null;
		const headerType = cleanText(response.headers?.get?.('content-type') || '', 120)
			.split(';')[0]
			.trim()
			.toLowerCase();
		if (headerType && !headerType.startsWith('image/')) return null;
		const buffer = await readResponseBuffer(response, MAX_AUDIT_IMAGE_BYTES);
		if (!buffer?.byteLength) return null;
		return {
			buffer,
			mimeType: headerType || 'image/jpeg'
		};
	} catch {
		return null;
	}
}

/**
 * @param {object} [options]
 * @param {any} [options.supabase]
 * @param {string} [options.title]
 * @param {string} [options.summary]
 * @param {string} [options.content]
 * @param {string} [options.articleId]
 * @param {((url: string) => Promise<any>) | null} [options.fetchImageImpl]
 * @param {((item: any) => Promise<any>) | null} [options.generateAltImpl]
 */
export async function auditLearnMarkdownAltText({
	supabase = null,
	title = '',
	summary = '',
	content = '',
	articleId = '',
	fetchImageImpl = null,
	generateAltImpl = null
} = {}) {
	if (typeof content !== 'string' || !content.trim()) {
		throw Object.assign(new Error('Add article content first.'), { code: 'INVALID_INPUT' });
	}

	const allImages = extractMarkdownImages(content);
	const flagged = allImages.filter((item) => item.needsRemediation).slice(0, MAX_AUDIT_IMAGES);
	if (!flagged.length) {
		return {
			totalImages: allImages.length,
			flaggedCount: 0,
			issues: [],
			proposals: [],
			draft: content
		};
	}

	const headings = extractMarkdownHeadings(content).map((heading) => heading.text);
	const storedAltByUrl = new Map();

	if (supabase) {
		try {
			const urls = [...new Set(flagged.map((item) => item.imageUrl).filter(Boolean))];
			if (urls.length) {
				const { data: assetRows } = await supabase
					.from('learn_assets')
					.select('public_url, file_name, mime_type, alt_text')
					.in('public_url', urls);
				for (const row of assetRows ?? []) {
					const verifiedAlt = sanitizeAltText(row?.alt_text || '', {
						fileName: row?.file_name || '',
						imageUrl: row?.public_url || ''
					});
					if (row?.public_url && verifiedAlt) {
						storedAltByUrl.set(row.public_url, verifiedAlt);
					}
				}
			}
			if (articleId && !storedAltByUrl.size) {
				const { data: linkedRows } = await supabase
					.from('learn_assets')
					.select('public_url, file_name, alt_text')
					.eq('article_id', articleId);
				for (const row of linkedRows ?? []) {
					const verifiedAlt = sanitizeAltText(row?.alt_text || '', {
						fileName: row?.file_name || '',
						imageUrl: row?.public_url || ''
					});
					if (row?.public_url && verifiedAlt) {
						storedAltByUrl.set(row.public_url, verifiedAlt);
					}
				}
			}
		} catch {
			// Best-effort asset metadata lookup; continue with AI synthesis.
		}
	}

	const aiConfigured =
		Boolean(generateAltImpl) ||
		isAiModelConfigured('multimodal_structured') ||
		isAiModelConfigured('structured_text');

	return runLearnMarkdownAltAudit({
		title,
		summary,
		content,
		headings,
		storedAltByUrl,
		maxImages: MAX_AUDIT_IMAGES,
		concurrency: AUDIT_CONCURRENCY,
		generateAlt: aiConfigured
			? async (item) => {
					if (typeof generateAltImpl === 'function') {
						return generateAltImpl(item);
					}
					const fetched = isAiModelConfigured('multimodal_structured')
						? await fetchAuditImageBytes(item.imageUrl, fetchImageImpl)
						: null;
					return generateLearnImageAltText({
						imageBuffer: fetched?.buffer ?? null,
						mimeType: fetched?.mimeType || 'image/jpeg',
						imageUrl: item.imageUrl,
						fileName: item.currentAlt,
						title,
						summary,
						sectionHeading: item.sectionHeading,
						headings,
						surroundingContext: item.surroundingContext,
						enclosingLinkUrl: item.enclosingLinkUrl,
						enclosingLinkText: item.enclosingLinkText,
						isSoleLinkContent: item.isSoleLinkContent
					});
				}
			: null
	});
}

export async function generateLearnAiTakeaways({ title = '', summary = '', content = '' } = {}) {
	const source = cleanText(content);
	if (!source) return null;
	try {
		const result = await generateJson(
			buildLearnTakeawaysPrompt({ title, summary, content: source }),
			TAKEAWAYS_SCHEMA,
			'learn_reading_aid',
			{ reasoningEffort: resolveLearnActionReasoningEffort('takeaways') }
		);
		return normalizeLearnAiTakeaways(result);
	} catch (error) {
		if (error?.code !== 'AI_UNAVAILABLE')
			console.warn('AI learn takeaways failed; using local reading aid.', error);
		return null;
	}
}

export async function withLearnAiReadingAid(payload, { generateAi = true } = {}) {
	const articleLength =
		typeof payload.body_markdown === 'string' ? payload.body_markdown.length : 0;
	const shouldGenerate = generateAi && articleLength <= LEARN_AI_SOURCE_LIMIT;
	const aiAid = await generateReadingAidWithFallback({
		generate: () =>
			shouldGenerate
				? generateLearnAiTakeaways({
						title: payload.title,
						summary: payload.summary,
						content: payload.body_markdown
					})
				: Promise.resolve(null),
		fallback: () =>
			generateLearnReadingAid({
				title: payload.title,
				summary: payload.summary,
				markdown: payload.body_markdown
			})
	});
	return { ...payload, reader_summary: aiAid.readerSummary, key_takeaways: aiAid.keyTakeaways };
}

export async function generateLearnWritingDraft({ title = '', content = '', prompt = '' } = {}) {
	const source = cleanText(content);
	const instruction = cleanText(prompt, 1200);
	if (!instruction)
		throw Object.assign(new Error('Add a writing instruction first.'), { code: 'INVALID_INPUT' });
	const result = await generateJson(
		buildLearnWritingPrompt({ title, prompt: instruction, content: source }),
		TEXT_SCHEMA,
		'learn_writing_assistant',
		{ reasoningEffort: resolveLearnActionReasoningEffort('write') }
	);
	const draft = normalizeLearnAiTextResult(result, 18_000);
	if (!draft) throw new Error('AI did not return a usable draft.');
	return draft;
}

export async function answerLearnArticleQuestion({ question, article }) {
	const result = await generateJson(
		buildLearnArticleQuestionPrompt(question, article),
		TEXT_SCHEMA,
		'learn_article_answer',
		{ reasoningEffort: resolveLearnActionReasoningEffort('ask') }
	);
	const answer = normalizeLearnAiTextResult(result, 2000);
	if (!answer) throw new Error('AI did not return a usable answer.');
	return answer;
}

function formatTitleSeries(items, limit = 3) {
	const titles = (Array.isArray(items) ? items : [])
		.map((item) => cleanText(item?.title, 120))
		.filter(Boolean)
		.slice(0, limit);
	if (titles.length === 0) return '';
	if (titles.length === 1) return `"${titles[0]}"`;
	if (titles.length === 2) return `"${titles[0]}" and "${titles[1]}"`;
	return `${titles
		.slice(0, -1)
		.map((title) => `"${title}"`)
		.join(', ')}, and "${titles[titles.length - 1]}"`;
}

function buildDeterministicLearnNavigationAnswer(
	groundedCandidates,
	{ categorySlug = '', categoryName = '' } = {}
) {
	const safeCandidates = Array.isArray(groundedCandidates) ? groundedCandidates : [];
	if (!safeCandidates.length) {
		return 'Here are relevant articles from the Learn library.';
	}

	const hasCategoryScope = Boolean(
		(categorySlug && categorySlug !== 'all') ||
		(categoryName && categoryName.toLowerCase() !== 'all')
	);
	const inScope = safeCandidates.filter((item) => !item?.cross_category_supplement);
	const supplements = safeCandidates.filter((item) => item?.cross_category_supplement);
	const scopeLabel = cleanText(categoryName || inScope[0]?.category_name || categorySlug, 80);
	const supplementCategories = [
		...new Set(supplements.map((item) => cleanText(item?.category_name, 80)).filter(Boolean))
	];
	const supplementCategoryLabel =
		supplementCategories.length > 0 ? supplementCategories.join(' and ') : 'other Learn categories';

	let fallbackText = '';
	if (hasCategoryScope && supplements.length > 0) {
		const supplementList = formatTitleSeries(supplements, 3);
		if (inScope.length > 0) {
			const inScopeList = formatTitleSeries(inScope, 3);
			fallbackText = `Start with ${inScopeList} in ${scopeLabel}. Because fewer than 5 guides are published in ${scopeLabel}, these results also include related guides from ${supplementCategoryLabel}${supplementList ? ` (${supplementList})` : ''}.`;
		} else {
			fallbackText = `Because fewer than 5 matching guides are published in ${scopeLabel}, these results include related guides from ${supplementCategoryLabel}${supplementList ? `: ${supplementList}` : ''}.`;
		}
	} else if (hasCategoryScope && scopeLabel) {
		const titleList = formatTitleSeries(safeCandidates, 3);
		fallbackText = `Here ${safeCandidates.length === 1 ? 'is a' : 'are'} ${scopeLabel} ${safeCandidates.length === 1 ? 'guide' : 'guides'} related to your request${titleList ? `: ${titleList}` : ''}.`;
	} else if (supplements.length > 0) {
		const primaryList = formatTitleSeries(inScope.length ? inScope : safeCandidates, 3);
		fallbackText = `Here are verified Learn guides related to your request${primaryList ? `, starting with ${primaryList}` : ''}, along with related guides from ${supplementCategoryLabel}.`;
	} else {
		const titleList = formatTitleSeries(safeCandidates, 3);
		fallbackText = `Here ${safeCandidates.length === 1 ? 'is a verified guide' : 'are verified guides'} from the Learn library related to your request${titleList ? `: ${titleList}` : ''}.`;
	}

	return (
		normalizeLearnAiTextResult({ text: fallbackText }, 800) ||
		'Here are relevant articles from the Learn library.'
	);
}

/**
 * @param {{
 *   supabase: any,
 *   question: string,
 *   categorySlug?: string,
 *   categoryName?: string
 * }} options
 */
export async function navigateLearnArticles({
	supabase,
	question,
	categorySlug = '',
	categoryName = ''
}) {
	if (!cleanText(question, 700))
		return { articles: [], answer: 'Describe what you are looking for.' };
	const cleanCategorySlug = cleanText(categorySlug, 120).toLowerCase();
	const cleanCategoryName = cleanText(categoryName, 120);
	const readerEffort = resolveLearnActionReasoningEffort('navigate');
	const intent = await generateJson(
		buildLearnNavigationIntentPrompt(question),
		NAVIGATION_INTENT_SCHEMA,
		'learn_navigation_intent',
		{ reasoningEffort: readerEffort }
	);
	const query = cleanText(intent.search_query, 300);
	if (!query) throw new Error('AI did not return a usable search query.');
	const originalQuery = cleanText(question, 700);
	const queries = [...new Set([query, originalQuery])];
	const retrievals = await Promise.all(
		queries.map((queryText) =>
			buildHybridArticleCandidates({
				supabase,
				queryText,
				categorySlug: cleanCategorySlug,
				categoryName: cleanCategoryName,
				limit: 24
			})
		)
	);
	const ranked = rankLearnNavigationCandidates(
		retrievals.flatMap((retrieval) => retrieval.candidates),
		queries,
		{
			categorySlug: cleanCategorySlug,
			categoryName: cleanCategoryName
		}
	);
	if (!ranked.length) {
		return {
			articles: [],
			answer:
				'I could not find a close match. Try a different phrase or browse the article categories.'
		};
	}
	const groundedCandidates = ranked.slice(0, 5).map((entry) => {
		const { article } = entry;
		const cardExcerpt = buildLearnCardExcerpt(article, 240);
		const snippet = entry.best_chunk_text
			? extractMatchedSnippet({
					query: `${query} ${originalQuery}`,
					heading: entry.best_chunk_heading || '',
					text: entry.best_chunk_text,
					fallbackExcerpt: cardExcerpt,
					maxLength: 240
				})
			: {
					matched_heading: entry.best_chunk_heading || null,
					matched_snippet: ''
				};
		const matchedHref = resolveLearnSectionHref(article, snippet.matched_heading);
		return {
			id: article.id,
			slug: article.slug,
			title: article.title,
			summary: article.summary || cardExcerpt,
			reader_summary: article.reader_summary || '',
			key_takeaways: Array.isArray(article.key_takeaways) ? article.key_takeaways.slice(0, 4) : [],
			category_slug: article.category_slug || '',
			category_name: article.category_name,
			cross_category_supplement: Boolean(entry.crossCategorySupplement),
			matched_heading: snippet.matched_heading,
			matched_href: matchedHref,
			matched_snippet: snippet.matched_snippet
		};
	});
	let answer = '';
	try {
		const explanation = await generateJson(
			buildLearnNavigationExplanationPrompt(question, groundedCandidates, {
				categorySlug: cleanCategorySlug,
				categoryName: cleanCategoryName
			}),
			TEXT_SCHEMA,
			'learn_navigation_explanation',
			{ reasoningEffort: readerEffort }
		);
		answer = normalizeLearnAiTextResult(explanation, 800);
	} catch (error) {
		console.warn('Learn navigation explanation fell back to deterministic summary.', error);
	}
	if (!answer) {
		answer = buildDeterministicLearnNavigationAnswer(groundedCandidates, {
			categorySlug: cleanCategorySlug,
			categoryName: cleanCategoryName
		});
	}
	const articles = groundedCandidates.map(
		({
			id,
			slug,
			title,
			summary,
			category_slug,
			category_name,
			cross_category_supplement,
			matched_heading,
			matched_href,
			matched_snippet
		}) => ({
			id,
			slug,
			title,
			summary,
			...(category_slug ? { category_slug } : {}),
			category_name,
			...(cross_category_supplement ? { cross_category_supplement: true } : {}),
			...(matched_heading ? { matched_heading } : {}),
			...(matched_href ? { matched_href } : {}),
			...(matched_snippet ? { matched_snippet } : {})
		})
	);
	return { articles, answer };
}
