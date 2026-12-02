import { stripMarkdown } from '#lib/learn/readingAid.js';
import {
	buildSafePassingLawsCatalogEntry,
	buildSafetyReportCatalogEntry,
	isSafePassingLawsCatalogArticle,
	isSafetyReportCatalogArticle,
	mergeSafePassingLawsIntoCatalog,
	mergeSafetyReportIntoCatalog,
	mergeStaticLearnCatalogEntries,
	slugifyLearn
} from '#lib/server/learnCatalog.js';
import { matchesLearnCategoryScope } from '#lib/server/learnAiCore.js';
import {
	buildDeterministicEmbedding,
	cosineSimilarity,
	parseLearnEmbedding,
	tokenizeLearnText
} from '#lib/server/learnDiscovery.js';
import {
	normalizeForMatch,
	parseLearnSearchConcepts,
	textContainsTerm
} from '#lib/server/learnSearch.js';
import { getUsStateName, normalizeUsStateCode } from '#lib/geo/usStates.js';

const PLACEHOLDER_LEARN_SLUG_PATTERN =
	/^(?:to-?do|todo|tbd|coming-soon|placeholder|draft|untitled)(?:$|-)/i;
const PLACEHOLDER_LEARN_TITLE_SET = new Set([
	'to do',
	'to-do',
	'todo',
	'tbd',
	'coming soon',
	'placeholder',
	'draft',
	'untitled'
]);

export function isPlaceholderLearnArticle(row) {
	const slug = safeTrim(row?.slug).toLowerCase();
	const title = safeTrim(row?.title)
		.toLowerCase()
		.replace(/[\s_-]+/g, ' ');
	if (!slug || !title) return true;
	if (slug === 'to-do' || PLACEHOLDER_LEARN_SLUG_PATTERN.test(slug)) return true;
	if (PLACEHOLDER_LEARN_TITLE_SET.has(title)) return true;
	return false;
}

const DEFAULT_ARTICLE_WEIGHTS = {
	lexical_weight: 0.28,
	semantic_weight: 0.32,
	freshness_weight: 0.15,
	personalization_weight: 0.17,
	location_weight: 0.08,
	diversity_weight: 0.06
};

const ARTICLE_CANDIDATE_SELECT =
	'id,slug,title,summary,reader_summary,key_takeaways,import_source_path,category_slug,category_name,subcategory_name,tags,audience,difficulty_level,ride_type,geo_scope,geo_city,geo_state,content_type,is_evergreen,metadata_confidence,updated_at,article_embedding';
const GLOBAL_RECENCY_LIMIT = 300;
const ARTICLE_FETCH_PAGE_SIZE = 1000;
const CHUNK_QUERY_BATCH_SIZE = 150;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}

/**
 * @param {string} left
 * @param {string} right
 */
function compareStringsAsc(left, right) {
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

/**
 * @param {any} updatedAt
 */
function parseSortableTimestamp(updatedAt) {
	if (!updatedAt) return Number.NEGATIVE_INFINITY;
	const parsed = Date.parse(String(updatedAt));
	return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Deterministic ordering comparator for candidate pools:
 * 1) Higher score first
 * 2) Newer updated_at timestamp first
 * 3) Lexicographical slug ascending
 * 4) Lexicographical id ascending
 *
 * @param {{ article?: any, score?: number }} left
 * @param {{ article?: any, score?: number }} right
 */
function compareCandidatesDeterministically(left, right) {
	const leftScore = Number.isFinite(left?.score) ? Number(left.score) : Number.NEGATIVE_INFINITY;
	const rightScore = Number.isFinite(right?.score) ? Number(right.score) : Number.NEGATIVE_INFINITY;
	if (rightScore !== leftScore) {
		return rightScore - leftScore;
	}
	const leftUpdated = parseSortableTimestamp(left?.article?.updated_at);
	const rightUpdated = parseSortableTimestamp(right?.article?.updated_at);
	if (rightUpdated !== leftUpdated) {
		return rightUpdated - leftUpdated;
	}
	const slugCmp = compareStringsAsc(
		safeTrim(left?.article?.slug).toLowerCase(),
		safeTrim(right?.article?.slug).toLowerCase()
	);
	if (slugCmp !== 0) {
		return slugCmp;
	}
	return compareStringsAsc(safeTrim(left?.article?.id), safeTrim(right?.article?.id));
}

function normalizeWeights(raw = {}) {
	const merged = {
		lexical_weight: Number(raw.lexical_weight ?? DEFAULT_ARTICLE_WEIGHTS.lexical_weight),
		semantic_weight: Number(raw.semantic_weight ?? DEFAULT_ARTICLE_WEIGHTS.semantic_weight),
		freshness_weight: Number(raw.freshness_weight ?? DEFAULT_ARTICLE_WEIGHTS.freshness_weight),
		personalization_weight: Number(
			raw.personalization_weight ?? DEFAULT_ARTICLE_WEIGHTS.personalization_weight
		),
		location_weight: Number(raw.location_weight ?? DEFAULT_ARTICLE_WEIGHTS.location_weight),
		diversity_weight: Number(raw.diversity_weight ?? DEFAULT_ARTICLE_WEIGHTS.diversity_weight)
	};
	const clamped = Object.fromEntries(
		Object.entries(merged).map(([key, value]) => [
			key,
			clamp(Number.isFinite(value) ? value : 0, 0.01, 1)
		])
	);
	const total = Object.values(clamped).reduce((sum, value) => sum + value, 0) || 1;
	return Object.fromEntries(
		Object.entries(clamped).map(([key, value]) => [key, Number((value / total).toFixed(3))])
	);
}

function normalizeArticle(row) {
	const categoryName = safeTrim(row?.category_name);
	const categorySlug = safeTrim(row?.category_slug).toLowerCase() || slugifyLearn(categoryName);
	return {
		id: row?.id ?? null,
		slug: row?.slug ?? null,
		title: row?.title ?? 'Learn article',
		summary: row?.summary ?? '',
		reader_summary: row?.reader_summary ?? '',
		key_takeaways: Array.isArray(row?.key_takeaways) ? row.key_takeaways : [],
		import_source_path: row?.import_source_path ?? null,
		category_slug: categorySlug,
		category_name: categoryName || categorySlug,
		subcategory_name: row?.subcategory_name ?? '',
		tags: Array.isArray(row?.tags) ? row.tags : [],
		audience: Array.isArray(row?.audience) ? row.audience : [],
		difficulty_level: row?.difficulty_level ?? 'all-levels',
		ride_type: row?.ride_type ?? 'mixed',
		geo_scope: row?.geo_scope ?? 'global',
		geo_city: row?.geo_city ?? '',
		geo_state: row?.geo_state ?? '',
		content_type: row?.content_type ?? 'reference',
		is_evergreen: row?.is_evergreen !== false,
		updated_at: row?.updated_at ?? null,
		metadata_confidence: Number(row?.metadata_confidence ?? 0.5),
		embedding: parseLearnEmbedding(row?.article_embedding)
	};
}

function normalizeChunk(row) {
	return {
		id: row?.id ?? null,
		article_id: row?.article_id ?? null,
		chunk_index: row?.chunk_index ?? 0,
		heading: row?.heading ?? '',
		chunk_text: row?.chunk_text ?? '',
		tags: Array.isArray(row?.tags) ? row.tags : [],
		embedding: parseLearnEmbedding(row?.embedding)
	};
}

export function inferArticleIntent(message) {
	const text = safeTrim(message).toLowerCase();
	if (!text) return 'general';
	if (
		/\b(polic(?:y|ies)|ordinances?|city\s+council|resolutions?|legislations?|bills?|sarah'?s\s+law|safe[- ]passing\s+laws?|passing\s+laws?|bike\s+laws?|bicycle\s+laws?|ballot\s+measures?)\b/.test(
			text
		)
	) {
		return 'policy';
	}
	if (
		/\b(checklists?|templates?|toolkits?|spreadsheets?|trackers?|worksheets?|victim\s+resources?)\b/.test(
			text
		) &&
		!/\bcrash\s+checklist\b/.test(text)
	) {
		return 'toolkit';
	}
	if (
		/\b(crash|crashes|collision|safety|safer|safe[- ](?:pass|passing|riding|commut\w*|street|streets|road|roads|lane|lanes)|make\s+.*\bsafe\w*|alert|injury|injuries|waiver|911|emergenc(?:y|ies)|helmets?|dooring|door\s+zone|dutch\s+reach|3\s*feet|three\s*feet|4\s*feet|four\s*feet|passing\s+distance|close[- ]pass(?:es|ing)?|blind\s+spots?|high\s+visibility|hi-?vis|first\s+aid|hit\s+and\s+run|ghost\s+bikes?)\b/.test(
			text
		)
	) {
		return 'safety';
	}
	if (/\b(advocacy|council)\b/.test(text)) return 'policy';
	if (/\b(story|example|case study|interview|spotlight)\b/.test(text)) return 'story';
	if (/\b(upcoming|event|calendar|this week|next week|today)\b/.test(text)) return 'event';
	if (/\b(how to|guide|help me|what should i do|steps)\b/.test(text)) return 'guide';
	return 'general';
}

function mapIntentToContentTypes(intent) {
	switch (intent) {
		case 'safety':
			return new Set(['safety', 'guide', 'toolkit', 'policy', 'reference']);
		case 'policy':
			return new Set(['policy', 'safety', 'toolkit', 'guide', 'reference']);
		case 'toolkit':
			return new Set(['toolkit', 'safety', 'guide', 'policy', 'reference']);
		case 'story':
			return new Set(['story', 'guide', 'reference']);
		case 'event':
			return new Set(['event', 'guide', 'reference']);
		case 'guide':
			return new Set(['guide', 'toolkit', 'safety', 'policy', 'reference']);
		default:
			return null;
	}
}

/**
 * Compute a soft intent alignment boost instead of hard-dropping non-matching content_type rows.
 *
 * @param {string} intent
 * @param {string} contentType
 * @returns {number}
 */
function computeSoftIntentBoost(intent, contentType) {
	if (!intent || intent === 'general') return 0.04;
	const normalizedType = safeTrim(contentType).toLowerCase() || 'reference';
	if (normalizedType === intent) return 0.14;
	const preferred = mapIntentToContentTypes(intent);
	if (preferred && preferred.has(normalizedType)) return 0.06;
	return 0.01;
}

function scoreLexicalMatch(tokens, haystack) {
	if (!tokens.length || !haystack) return 0;
	const normalized = normalizeForMatch(haystack);
	if (!normalized) return 0;
	let hits = 0;
	for (const token of tokens) {
		if (textContainsTerm(normalized, token)) hits += 1;
	}
	return hits / Math.max(tokens.length, 1);
}

/**
 * Score concept groups against a normalized text field on word boundaries.
 *
 * @param {Array<{ terms: string[], isCore: boolean }>} conceptGroups
 * @param {string} normalizedField
 * @returns {{ ratio: number, coreRatio: number, phraseHits: number }}
 */
function scoreConceptGroupsInField(conceptGroups, normalizedField) {
	if (!conceptGroups.length || !normalizedField) {
		return { ratio: 0, coreRatio: 0, phraseHits: 0 };
	}
	let matched = 0;
	let coreTotal = 0;
	let coreMatched = 0;
	let phraseHits = 0;

	for (const group of conceptGroups) {
		if (group.isCore) coreTotal += 1;
		let groupHit = false;
		for (const term of group.terms) {
			if (textContainsTerm(normalizedField, term)) {
				groupHit = true;
				if (term.includes(' ')) phraseHits += 1;
			}
		}
		if (groupHit) {
			matched += 1;
			if (group.isCore) coreMatched += 1;
		}
	}

	return {
		ratio: matched / conceptGroups.length,
		coreRatio: coreTotal > 0 ? coreMatched / coreTotal : matched / conceptGroups.length,
		phraseHits
	};
}

/**
 * Hierarchically score title > takeaways/summary > metadata/tags, returning
 * both normalized [0, 1.45] lexical relevance and whether title is a strong hit.
 *
 * @param {{
 *   article: any,
 *   queryTokens: string[],
 *   parsedConcepts: ReturnType<typeof parseLearnSearchConcepts>
 * }} options
 */
function scoreStructuredArticleMatch({ article, queryTokens, parsedConcepts }) {
	const titleNorm = normalizeForMatch(
		`${article.title || ''} ${String(article.slug || '').replace(/-/g, ' ')}`
	);
	const takeawayNorm = normalizeForMatch(
		[article.summary, article.reader_summary, ...(article.key_takeaways || [])]
			.filter(Boolean)
			.join(' ')
	);
	const metaNorm = normalizeForMatch(
		[
			article.category_name,
			article.subcategory_name,
			...(article.tags || []),
			...(article.audience || [])
		]
			.filter(Boolean)
			.join(' ')
	);

	const conceptGroups = parsedConcepts.conceptGroups || [];
	const titleConcept = scoreConceptGroupsInField(conceptGroups, titleNorm);
	const takeawayConcept = scoreConceptGroupsInField(conceptGroups, takeawayNorm);
	const metaConcept = scoreConceptGroupsInField(conceptGroups, metaNorm);

	const titleTokenRatio = scoreLexicalMatch(queryTokens, titleNorm);
	const takeawayTokenRatio = scoreLexicalMatch(queryTokens, takeawayNorm);
	const metaTokenRatio = scoreLexicalMatch(queryTokens, metaNorm);

	const titleScore = Math.max(titleConcept.coreRatio, titleTokenRatio);
	const takeawayScore = Math.max(takeawayConcept.ratio, takeawayTokenRatio);
	const metaScore = Math.max(metaConcept.ratio, metaTokenRatio);

	const exactNormalizedPhraseInTitle =
		parsedConcepts.normalized.length >= 4 && textContainsTerm(titleNorm, parsedConcepts.normalized);
	const hasStrongTitleMatch =
		exactNormalizedPhraseInTitle ||
		titleConcept.phraseHits > 0 ||
		(conceptGroups.length > 0 && titleConcept.coreRatio >= 0.75) ||
		(queryTokens.length > 0 && titleTokenRatio >= 0.65);

	const weighted =
		titleScore * 0.56 +
		takeawayScore * 0.31 +
		metaScore * 0.13 +
		(exactNormalizedPhraseInTitle ? 0.32 : 0) +
		Math.min(0.24, titleConcept.phraseHits * 0.14) +
		Math.min(0.12, takeawayConcept.phraseHits * 0.06) +
		(hasStrongTitleMatch ? 0.18 : 0);

	return {
		lexical: clamp(weighted, 0, 1.45),
		titleScore,
		takeawayScore,
		hasStrongTitleMatch
	};
}

function computeFreshnessScore(updatedAt, isEvergreen) {
	if (!updatedAt) return 0.2;
	const ts = new Date(updatedAt).getTime();
	if (!Number.isFinite(ts)) return 0.2;
	const ageDays = (Date.now() - ts) / 86400000;
	if (ageDays <= 7) return isEvergreen ? 0.75 : 1;
	if (ageDays <= 30) return isEvergreen ? 0.65 : 0.82;
	if (ageDays <= 120) return isEvergreen ? 0.58 : 0.55;
	return isEvergreen ? 0.52 : 0.25;
}

function buildArticleText(article) {
	return [
		article.title,
		article.summary,
		article.reader_summary,
		...(article.key_takeaways || []),
		article.category_slug,
		article.category_name,
		article.subcategory_name,
		article.content_type,
		article.difficulty_level,
		article.ride_type,
		article.geo_scope,
		article.geo_city,
		article.geo_state,
		...(article.tags || []),
		...(article.audience || [])
	]
		.filter(Boolean)
		.join(' ')
		.toLowerCase();
}

function buildFeedbackSignals(feedbackEvents = []) {
	const likedArticleIds = new Set();
	const hiddenArticleIds = new Set();
	for (const event of feedbackEvents) {
		if (!event?.article_id) continue;
		const id = String(event.article_id);
		const type = String(event.feedback_type || '').toLowerCase();
		if (type === 'hide') {
			hiddenArticleIds.add(id);
			likedArticleIds.delete(id);
			continue;
		}
		if (
			type === 'save' ||
			type === 'click' ||
			(type === 'dwell' && Number(event.dwell_seconds || 0) >= 20)
		) {
			if (!hiddenArticleIds.has(id)) likedArticleIds.add(id);
		}
	}
	return { likedArticleIds, hiddenArticleIds };
}

/**
 * @typedef {{
 *   article: any,
 *   score: number,
 *   hasStrongTitleMatch?: boolean,
 *   features: Record<string, number>,
 *   best_chunk_id?: any,
 *   best_chunk_heading?: string | null,
 *   best_chunk_text?: string
 * }} ScoredLearnCandidate
 */

/**
 * @param {ScoredLearnCandidate[]} candidates
 * @param {number} limit
 * @param {number} [diversityWeight]
 * @returns {ScoredLearnCandidate[]}
 */
function diversifyCandidates(candidates, limit, diversityWeight = 0.06) {
	/** @type {ScoredLearnCandidate[]} */
	const selected = [];
	const usedTags = new Map();
	const usedContentTypes = new Map();
	const pool = [...candidates].sort(compareCandidatesDeterministically);

	while (selected.length < limit && pool.length) {
		let bestIndex = 0;
		let bestScore = Number.NEGATIVE_INFINITY;

		for (let i = 0; i < pool.length; i += 1) {
			const candidate = pool[i];
			let penalty = 0;
			// Exempt strong title/concept hits from diversity penalties so core guides aren't demoted.
			if (!candidate.hasStrongTitleMatch) {
				const contentTypeUses = usedContentTypes.get(candidate.article.content_type) || 0;
				penalty += contentTypeUses * diversityWeight * 0.8;
				for (const tag of candidate.article.tags.slice(0, 4)) {
					penalty += (usedTags.get(tag) || 0) * diversityWeight * 0.35;
				}
			}
			const score = candidate.score - penalty;
			if (
				score > bestScore ||
				(score === bestScore && compareCandidatesDeterministically(candidate, pool[bestIndex]) < 0)
			) {
				bestScore = score;
				bestIndex = i;
			}
		}

		const [picked] = pool.splice(bestIndex, 1);
		selected.push(picked);
		usedContentTypes.set(
			picked.article.content_type,
			(usedContentTypes.get(picked.article.content_type) || 0) + 1
		);
		for (const tag of picked.article.tags.slice(0, 4)) {
			usedTags.set(tag, (usedTags.get(tag) || 0) + 1);
		}
	}

	return selected;
}

/**
 * @param {any} supabase
 * @param {(query: any) => any} applyFilters
 * @param {{ maxRows?: number | null }} [options]
 * @returns {Promise<{ data: any[], error: any }>}
 */
async function fetchPublishedArticleRows(supabase, applyFilters, { maxRows = null } = {}) {
	const createBaseQuery = () => {
		let query = supabase
			.from('learn_articles')
			.select(ARTICLE_CANDIDATE_SELECT)
			.eq('is_published', true);
		if (typeof query.neq === 'function') {
			query = query.neq('slug', 'to-do');
		}
		return applyFilters(query);
	};

	if (typeof maxRows === 'number' && Number.isFinite(maxRows)) {
		const response = await createBaseQuery()
			.order('updated_at', { ascending: false })
			.limit(maxRows);
		return {
			data: Array.isArray(response?.data) ? response.data : [],
			error: response?.error || null
		};
	}

	const probeQuery = createBaseQuery().order('updated_at', { ascending: false });
	if (typeof probeQuery.range !== 'function') {
		const response = await probeQuery;
		return {
			data: Array.isArray(response?.data) ? response.data : [],
			error: response?.error || null
		};
	}

	/** @type {any[]} */
	const pagedRows = [];
	let offset = 0;
	while (true) {
		const pageQuery = createBaseQuery()
			.order('updated_at', { ascending: false })
			.order('id', { ascending: true })
			.range(offset, offset + ARTICLE_FETCH_PAGE_SIZE - 1);
		const response = await pageQuery;
		if (response?.error) {
			return { data: pagedRows, error: response.error };
		}
		const batch = Array.isArray(response?.data) ? response.data : [];
		pagedRows.push(...batch);
		if (batch.length < ARTICLE_FETCH_PAGE_SIZE) {
			break;
		}
		offset += ARTICLE_FETCH_PAGE_SIZE;
	}
	return { data: pagedRows, error: null };
}

/**
 * @param {any} supabase
 * @param {{ resolvedCategorySlug: string, resolvedCategoryName: string }} scope
 * @returns {Promise<{ data: any[], error: any }>}
 */
async function fetchRequestedCategoryArticleRows(
	supabase,
	{ resolvedCategorySlug, resolvedCategoryName }
) {
	const inferredCategoryName =
		resolvedCategoryName ||
		resolvedCategorySlug.replace(/(?:^|-)([a-z])/g, (_, ch, offset) =>
			offset > 0 ? ` ${ch.toUpperCase()}` : ch.toUpperCase()
		);

	/** @type {Array<Promise<{ data: any[], error: any }>>} */
	const tasks = [];
	if (resolvedCategorySlug) {
		tasks.push(
			fetchPublishedArticleRows(supabase, (query) =>
				query.eq('category_slug', resolvedCategorySlug)
			)
		);
	}
	if (inferredCategoryName) {
		tasks.push(
			fetchPublishedArticleRows(supabase, (query) => {
				if (typeof query.ilike === 'function' && !/[%_\\]/.test(inferredCategoryName)) {
					return query.ilike('category_name', inferredCategoryName);
				}
				return query.eq('category_name', inferredCategoryName);
			})
		);
	}

	const results = await Promise.all(tasks);
	const successful = results.filter((result) => !result.error);
	if (!successful.length) {
		return {
			data: [],
			error: results.find((result) => result.error)?.error || null
		};
	}

	const dedupedById = new Map();
	for (const result of successful) {
		for (const row of result.data) {
			if (row?.id === null || row?.id === undefined) continue;
			const idKey = String(row.id);
			if (!dedupedById.has(idKey)) {
				dedupedById.set(idKey, row);
			}
		}
	}
	return { data: [...dedupedById.values()], error: null };
}

/**
 * @param {any} article
 * @param {{
 *   inActiveCategory: boolean,
 *   intent: string,
 *   queryTokens: string[],
 *   parsedConcepts: ReturnType<typeof parseLearnSearchConcepts>,
 *   queryEmbedding: number[],
 *   interestTokens: string[],
 *   locationTokens: string[],
 *   likedArticleIds: Set<string>,
 *   normalizedWeights: Record<string, number>
 * }} context
 * @returns {ScoredLearnCandidate}
 */
function scoreArticleCandidate(
	article,
	{
		inActiveCategory,
		intent,
		queryTokens,
		parsedConcepts,
		queryEmbedding,
		interestTokens,
		locationTokens,
		likedArticleIds,
		normalizedWeights
	}
) {
	const articleId = String(article.id);
	const text = buildArticleText(article);
	const structured = scoreStructuredArticleMatch({
		article,
		queryTokens,
		parsedConcepts
	});
	const lexical = structured.lexical;
	const semantic = clamp((cosineSimilarity(queryEmbedding, article.embedding) + 1) / 2, 0, 1);
	const freshness = computeFreshnessScore(article.updated_at, article.is_evergreen);
	const personalization =
		0.4 * scoreLexicalMatch(interestTokens, text) + (likedArticleIds.has(articleId) ? 0.6 : 0);
	const location =
		0.7 *
			scoreLexicalMatch(
				locationTokens,
				`${article.geo_city} ${article.geo_state} ${article.geo_scope}`
			) +
		(article.geo_scope === 'global' || article.geo_scope === 'national' ? 0.12 : 0.0);

	const categoryMatch = inActiveCategory ? 1 : 0;
	const metadataBoost =
		(inActiveCategory ? 0.55 : 0) +
		computeSoftIntentBoost(intent, article.content_type) +
		(article.metadata_confidence >= 0.7 ? 0.05 : 0) +
		(article.audience?.length ? 0.03 : 0);

	const score =
		normalizedWeights.lexical_weight * lexical * 1.45 +
		normalizedWeights.semantic_weight * semantic +
		normalizedWeights.freshness_weight * freshness +
		normalizedWeights.personalization_weight * personalization +
		normalizedWeights.location_weight * location +
		metadataBoost;

	return {
		article,
		score,
		hasStrongTitleMatch: structured.hasStrongTitleMatch,
		features: {
			lexical,
			title_lexical: structured.titleScore,
			takeaway_lexical: structured.takeawayScore,
			semantic,
			freshness,
			personalization,
			location,
			category_match: categoryMatch
		}
	};
}

/**
 * @param {{
 *   supabase: any,
 *   candidates: ScoredLearnCandidate[],
 *   hasSyncedReport: boolean,
 *   reportEntry: any,
 *   hasSyncedSafePassingLaws: boolean,
 *   safePassingLawsEntry: any,
 *   queryTokens: string[],
 *   parsedConcepts: ReturnType<typeof parseLearnSearchConcepts>,
 *   queryEmbedding: number[],
 *   normalizedWeights: Record<string, number>
 * }} options
 */
async function enrichCandidatesWithChunks({
	supabase,
	candidates,
	hasSyncedReport,
	reportEntry,
	hasSyncedSafePassingLaws,
	safePassingLawsEntry,
	queryTokens,
	parsedConcepts,
	queryEmbedding,
	normalizedWeights
}) {
	const articleIdsForChunks = candidates.map((entry) => entry.article.id).filter(Boolean);
	if (!articleIdsForChunks.length) return;

	/** @type {any[]} */
	const fetchedChunkRows = [];
	for (let offset = 0; offset < articleIdsForChunks.length; offset += CHUNK_QUERY_BATCH_SIZE) {
		const batchIds = articleIdsForChunks.slice(offset, offset + CHUNK_QUERY_BATCH_SIZE);
		const { data: chunkRows, error: chunkError } = await supabase
			.from('learn_article_chunks')
			.select('id,article_id,chunk_index,heading,chunk_text,tags,embedding')
			.in('article_id', batchIds)
			.order('chunk_index', { ascending: true });
		if (!chunkError && Array.isArray(chunkRows)) {
			fetchedChunkRows.push(...chunkRows);
		}
	}

	const mergedChunkRows = [...fetchedChunkRows];
	if (!hasSyncedReport && articleIdsForChunks.includes(reportEntry.card.id)) {
		mergedChunkRows.push(...reportEntry.chunks);
	}
	if (!hasSyncedSafePassingLaws && articleIdsForChunks.includes(safePassingLawsEntry.card.id)) {
		mergedChunkRows.push(...safePassingLawsEntry.chunks);
	}
	if (!mergedChunkRows.length) return;

	const chunkMap = new Map();
	for (const row of mergedChunkRows.map(normalizeChunk)) {
		const key = String(row.article_id);
		if (!chunkMap.has(key)) chunkMap.set(key, []);
		chunkMap.get(key).push(row);
	}
	for (const chunkList of chunkMap.values()) {
		chunkList.sort(
			(a, b) =>
				Number(a.chunk_index || 0) - Number(b.chunk_index || 0) ||
				compareStringsAsc(safeTrim(a.id), safeTrim(b.id))
		);
	}

	const conceptGroups = parsedConcepts.conceptGroups || [];
	for (const entry of candidates) {
		const chunks = chunkMap.get(String(entry.article.id)) || [];
		let bestChunkSemantic = 0;
		let bestChunkLexical = 0;
		let bestHeadingLexical = 0;
		let bestChunkCombined = 0;
		/** @type {any} */
		let bestChunk = null;
		for (const chunk of chunks) {
			const semantic = clamp((cosineSimilarity(queryEmbedding, chunk.embedding) + 1) / 2, 0, 1);
			if (semantic > bestChunkSemantic) bestChunkSemantic = semantic;
			const headingNorm = normalizeForMatch(chunk.heading || '');
			const bodyNorm = normalizeForMatch(chunk.chunk_text || '');
			const headingConcept = scoreConceptGroupsInField(conceptGroups, headingNorm);
			const bodyConcept = scoreConceptGroupsInField(conceptGroups, bodyNorm);
			const headingLex = Math.max(
				headingConcept.ratio,
				scoreLexicalMatch(queryTokens, headingNorm)
			);
			const bodyLex = Math.max(bodyConcept.ratio, scoreLexicalMatch(queryTokens, bodyNorm));
			// Weight section heading matches above body text
			const lexical = clamp(
				headingLex * 0.62 +
					bodyLex * 0.38 +
					Math.min(0.16, headingConcept.phraseHits * 0.1) +
					Math.min(0.1, bodyConcept.phraseHits * 0.05),
				0,
				1.2
			);
			if (headingLex > bestHeadingLexical) bestHeadingLexical = headingLex;
			if (lexical > bestChunkLexical) bestChunkLexical = lexical;
			const combined = semantic * 0.35 + lexical * 0.65;
			if (combined >= bestChunkCombined) {
				bestChunkCombined = combined;
				bestChunk = chunk;
			}
		}

		entry.features.chunk_semantic = bestChunkSemantic;
		entry.features.chunk_lexical = bestChunkLexical;
		entry.features.heading_lexical = bestHeadingLexical;
		if (bestHeadingLexical >= 0.85) {
			entry.hasStrongTitleMatch = true;
		}
		entry.best_chunk_id = bestChunk?.id || null;
		entry.best_chunk_heading = bestChunk?.heading || null;
		entry.best_chunk_text = bestChunk?.chunk_text
			? stripMarkdown(bestChunk.chunk_text).slice(0, 360)
			: '';
		entry.score +=
			normalizedWeights.semantic_weight * bestChunkSemantic * 0.2 +
			normalizedWeights.lexical_weight * (bestHeadingLexical * 0.22 + bestChunkLexical * 0.18);
	}
}

/**
 * @param {{
 *   supabase: any,
 *   queryText: any,
 *   categorySlug?: string | null,
 *   categoryName?: string | null,
 *   profileContext?: any,
 *   locationHint?: any,
 *   historyTerms?: string[],
 *   feedbackEvents?: any[],
 *   userWeights?: any,
 *   limit?: number
 * }} options
 */
export async function buildHybridArticleCandidates({
	supabase,
	queryText,
	categorySlug = null,
	categoryName = null,
	profileContext = null,
	locationHint = null,
	historyTerms = [],
	feedbackEvents = [],
	userWeights = null,
	limit = 24
}) {
	const effectiveLimit = Math.max(1, Math.floor(Number(limit) || 24));
	const chunkShortlistLimit = Math.max(effectiveLimit * 3, 48);
	const normalizedWeights = normalizeWeights(userWeights || DEFAULT_ARTICLE_WEIGHTS);
	const intent = inferArticleIntent(queryText);
	const parsedConcepts = parseLearnSearchConcepts(String(queryText || ''));
	const queryTokens = parsedConcepts.tokens.length
		? parsedConcepts.tokens
		: tokenizeLearnText(queryText);
	const queryEmbedding = buildDeterministicEmbedding(
		queryTokens.join(' ') || String(queryText || 'learn article')
	);
	const cleanCategorySlug = safeTrim(categorySlug).toLowerCase();
	const cleanCategoryName = safeTrim(categoryName);
	const resolvedCategorySlug =
		cleanCategorySlug && cleanCategorySlug !== 'all'
			? slugifyLearn(cleanCategorySlug)
			: cleanCategoryName && cleanCategoryName.toLowerCase() !== 'all'
				? slugifyLearn(cleanCategoryName)
				: '';
	const resolvedCategoryName =
		cleanCategoryName && cleanCategoryName.toLowerCase() !== 'all' ? cleanCategoryName : '';
	const hasCategoryScope = Boolean(resolvedCategorySlug || resolvedCategoryName);

	const rawLocation = locationHint || profileContext?.location || '';
	const expandedLocationParts = [rawLocation];
	for (const part of String(rawLocation).split(/[,\s]+/)) {
		const code = normalizeUsStateCode(part);
		if (code) {
			expandedLocationParts.push(code, getUsStateName(code));
		}
	}
	const locationTokens = tokenizeLearnText(expandedLocationParts.filter(Boolean).join(' ')).filter(
		(token) => token.length >= 2
	);
	const feedbackSignals = buildFeedbackSignals(feedbackEvents);
	const interestTokens = [
		...(profileContext?.interests || []).flatMap((value) => tokenizeLearnText(value)),
		...(historyTerms || [])
	];
	const reportEntry = buildSafetyReportCatalogEntry();
	const safePassingLawsEntry = buildSafePassingLawsCatalogEntry();
	const scoringShared = {
		intent,
		queryTokens,
		parsedConcepts,
		queryEmbedding,
		interestTokens,
		locationTokens,
		likedArticleIds: feedbackSignals.likedArticleIds,
		normalizedWeights
	};

	/** @type {ScoredLearnCandidate[]} */
	let diverse = [];

	if (hasCategoryScope) {
		const categoryResponse = await fetchRequestedCategoryArticleRows(supabase, {
			resolvedCategorySlug,
			resolvedCategoryName
		});
		if (categoryResponse.error) {
			console.warn('Unable to load learn article candidates', categoryResponse.error);
			return { intent, candidates: [] };
		}

		let hasSyncedReport = categoryResponse.data.some((row) => isSafetyReportCatalogArticle(row));
		let hasSyncedSafePassingLaws = categoryResponse.data.some((row) =>
			isSafePassingLawsCatalogArticle(row)
		);
		let categoryRawRows = categoryResponse.data;
		if (
			matchesLearnCategoryScope(reportEntry.card, {
				categorySlug: categorySlug || '',
				categoryName: categoryName || ''
			})
		) {
			categoryRawRows = mergeSafetyReportIntoCatalog(categoryRawRows, {
				categorySlug: reportEntry.card.category_slug
			});
		}
		if (
			matchesLearnCategoryScope(safePassingLawsEntry.card, {
				categorySlug: categorySlug || '',
				categoryName: categoryName || ''
			})
		) {
			categoryRawRows = mergeSafePassingLawsIntoCatalog(categoryRawRows, {
				categorySlug: safePassingLawsEntry.card.category_slug
			});
		}

		/** @type {ScoredLearnCandidate[]} */
		const inCategoryPrelim = [];
		const inCategoryIdSet = new Set();
		for (const article of categoryRawRows.map(normalizeArticle)) {
			if (!article.id || isPlaceholderLearnArticle(article)) continue;
			const articleId = String(article.id);
			if (inCategoryIdSet.has(articleId) || feedbackSignals.hiddenArticleIds.has(articleId)) {
				continue;
			}
			if (
				!matchesLearnCategoryScope(article, {
					categorySlug: categorySlug || '',
					categoryName: categoryName || ''
				})
			) {
				continue;
			}
			inCategoryIdSet.add(articleId);
			inCategoryPrelim.push(
				scoreArticleCandidate(article, {
					...scoringShared,
					inActiveCategory: true
				})
			);
		}

		// Prioritize the requested-category pool deterministically before applying any shortlist cutoff.
		inCategoryPrelim.sort(compareCandidatesDeterministically);
		let inCategoryShortlist = inCategoryPrelim.slice(0, chunkShortlistLimit);

		const initialRemainingSlots = Math.max(0, effectiveLimit - inCategoryShortlist.length);
		/** @type {ScoredLearnCandidate[]} */
		let supplementShortlist = [];

		if (initialRemainingSlots > 0) {
			const supplementResponse = await fetchPublishedArticleRows(supabase, (query) => query, {
				maxRows: GLOBAL_RECENCY_LIMIT
			});
			if (supplementResponse.error) {
				console.warn(
					'Unable to load supplemental learn article candidates',
					supplementResponse.error
				);
			} else {
				hasSyncedReport =
					hasSyncedReport ||
					supplementResponse.data.some((row) => isSafetyReportCatalogArticle(row));
				hasSyncedSafePassingLaws =
					hasSyncedSafePassingLaws ||
					supplementResponse.data.some((row) => isSafePassingLawsCatalogArticle(row));
				const supplementRawRows = mergeStaticLearnCatalogEntries(supplementResponse.data);

				/** @type {ScoredLearnCandidate[]} */
				const supplementPrelim = [];
				let promotedCategoryMatch = false;
				for (const article of supplementRawRows.map(normalizeArticle)) {
					if (!article.id || isPlaceholderLearnArticle(article)) continue;
					const articleId = String(article.id);
					if (inCategoryIdSet.has(articleId) || feedbackSignals.hiddenArticleIds.has(articleId)) {
						continue;
					}
					const matchesScope = matchesLearnCategoryScope(article, {
						categorySlug: categorySlug || '',
						categoryName: categoryName || ''
					});
					if (matchesScope) {
						inCategoryIdSet.add(articleId);
						inCategoryPrelim.push(
							scoreArticleCandidate(article, {
								...scoringShared,
								inActiveCategory: true
							})
						);
						promotedCategoryMatch = true;
						continue;
					}
					supplementPrelim.push(
						scoreArticleCandidate(article, {
							...scoringShared,
							inActiveCategory: false
						})
					);
				}

				if (promotedCategoryMatch) {
					inCategoryPrelim.sort(compareCandidatesDeterministically);
					inCategoryShortlist = inCategoryPrelim.slice(0, chunkShortlistLimit);
				}

				const updatedRemainingSlots = Math.max(0, effectiveLimit - inCategoryShortlist.length);
				if (updatedRemainingSlots > 0) {
					supplementPrelim.sort(compareCandidatesDeterministically);
					supplementShortlist = supplementPrelim.slice(0, Math.max(updatedRemainingSlots * 3, 48));
				}
			}
		}

		await enrichCandidatesWithChunks({
			supabase,
			candidates: [...inCategoryShortlist, ...supplementShortlist],
			hasSyncedReport,
			reportEntry,
			hasSyncedSafePassingLaws,
			safePassingLawsEntry,
			queryTokens,
			parsedConcepts,
			queryEmbedding,
			normalizedWeights
		});

		inCategoryShortlist.sort(compareCandidatesDeterministically);
		const primarySelected = diversifyCandidates(
			inCategoryShortlist,
			effectiveLimit,
			normalizedWeights.diversity_weight
		);
		const remainingSlots = Math.max(0, effectiveLimit - primarySelected.length);
		let supplementSelected = /** @type {ScoredLearnCandidate[]} */ ([]);
		if (remainingSlots > 0 && supplementShortlist.length > 0) {
			supplementShortlist.sort(compareCandidatesDeterministically);
			supplementSelected = diversifyCandidates(
				supplementShortlist,
				remainingSlots,
				normalizedWeights.diversity_weight
			);
		}
		diverse = [...primarySelected, ...supplementSelected];
	} else {
		const articleRowsResponse = await fetchPublishedArticleRows(supabase, (query) => query, {
			maxRows: GLOBAL_RECENCY_LIMIT
		});
		if (articleRowsResponse.error) {
			console.warn('Unable to load learn article candidates', articleRowsResponse.error);
			return { intent, candidates: [] };
		}

		const fetchedRows = [...articleRowsResponse.data];
		const hasSyncedReport = fetchedRows.some((row) => isSafetyReportCatalogArticle(row));
		const hasSyncedSafePassingLaws = fetchedRows.some((row) =>
			isSafePassingLawsCatalogArticle(row)
		);
		const rawRows = mergeStaticLearnCatalogEntries(fetchedRows);

		/** @type {ScoredLearnCandidate[]} */
		const prelim = [];
		for (const article of rawRows.map(normalizeArticle)) {
			if (!article.id || isPlaceholderLearnArticle(article)) continue;
			const articleId = String(article.id);
			if (feedbackSignals.hiddenArticleIds.has(articleId)) continue;
			prelim.push(
				scoreArticleCandidate(article, {
					...scoringShared,
					inActiveCategory: false
				})
			);
		}

		prelim.sort(compareCandidatesDeterministically);
		const topForChunking = prelim.slice(0, chunkShortlistLimit);
		await enrichCandidatesWithChunks({
			supabase,
			candidates: topForChunking,
			hasSyncedReport,
			reportEntry,
			hasSyncedSafePassingLaws,
			safePassingLawsEntry,
			queryTokens,
			parsedConcepts,
			queryEmbedding,
			normalizedWeights
		});

		topForChunking.sort(compareCandidatesDeterministically);
		diverse = diversifyCandidates(
			topForChunking,
			effectiveLimit,
			normalizedWeights.diversity_weight
		);
	}

	return {
		intent,
		weights: normalizedWeights,
		candidates: diverse
	};
}
