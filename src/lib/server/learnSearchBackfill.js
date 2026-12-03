import { generateLearnReadingAid, isGenericLearnPlaceholder } from '../learn/readingAid.js';
import {
	isProtectedLearnCatalogArticle,
	SAFETY_REPORT_SLUG,
	syncSafetyReportToDatabase
} from './learnCatalog.js';
import {
	buildLearnArticleChunks,
	inferLearnArticleSearchSignals,
	syncLearnArticleChunks
} from './learnDiscovery.js';

/**
 * Build the learn_articles update for the search backfill.
 * In index-only mode only the derived embedding is written, so curated
 * metadata (tags, audience, difficulty, geo, content_type, summaries) is never touched.
 * @param {{ article: any, signals: any, readingAid: { readerSummary: string, keyTakeaways: string[] }, editorUserId: string | null, indexOnly?: boolean }} options
 * @returns {Record<string, any>}
 */
export function buildLearnArticleBackfillUpdate({
	article,
	signals,
	readingAid,
	editorUserId,
	indexOnly = false
}) {
	if (indexOnly) {
		return { article_embedding: signals.embedding_literal };
	}
	return {
		reader_summary:
			article.reader_summary && !isGenericLearnPlaceholder(article.reader_summary)
				? article.reader_summary
				: readingAid.readerSummary,
		key_takeaways:
			Array.isArray(article.key_takeaways) && article.key_takeaways.length
				? article.key_takeaways
				: readingAid.keyTakeaways,
		tags: signals.tags,
		audience: signals.audience,
		difficulty_level: signals.difficulty_level,
		ride_type: signals.ride_type,
		geo_scope: signals.geo_scope,
		geo_city: signals.geo_city,
		geo_state: signals.geo_state,
		content_type: signals.content_type,
		is_evergreen: signals.is_evergreen,
		metadata_confidence: signals.metadata_confidence,
		article_embedding: signals.embedding_literal,
		...(editorUserId ? { updated_by_user_id: editorUserId } : {})
	};
}

/**
 * Execute the Learn search index and metadata backfill across `learn_articles`.
 * When `indexOnly` is `false` (default), recomputes search signals (`content_type`,
 * `geo_scope`, `geo_city`, `geo_state`, `tags`, `audience`, `difficulty_level`,
 * `ride_type`, `is_evergreen`, `metadata_confidence`, `article_embedding`),
 * rebuilds chunks, and synchronizes `Safer Cycling, Better Messages`.
 *
 * @param {{
 *   supabase: any,
 *   indexOnly?: boolean,
 *   pageSize?: number,
 *   logger?: Pick<Console, 'log' | 'warn'>
 * }} options
 */
export async function runLearnSearchIndexBackfill({
	supabase,
	indexOnly = false,
	pageSize = 100,
	logger = console
}) {
	let processed = 0;
	let from = 0;
	/** @type {string | null} */
	let fallbackAuthorUserId = null;

	while (true) {
		const to = from + pageSize - 1;
		const { data: rows, error } = await supabase
			.from('learn_articles')
			.select(
				'id,slug,title,summary,reader_summary,key_takeaways,body_markdown,category_name,subcategory_name,import_source_path,created_by_user_id,updated_by_user_id'
			)
			.order('id', { ascending: true })
			.range(from, to);
		if (error) throw error;
		if (!rows?.length) break;

		for (const article of rows) {
			const editorUserId = article.updated_by_user_id || article.created_by_user_id || null;
			if (!fallbackAuthorUserId && editorUserId) {
				fallbackAuthorUserId = editorUserId;
			}

			// Authoritative static catalog entries (Safer Cycling report and State Safe-Passing Laws)
			// are managed directly from structured sources rather than wiki markdown inference.
			if (isProtectedLearnCatalogArticle(article)) {
				continue;
			}

			const readingAid = generateLearnReadingAid({
				title: article.title || '',
				summary: article.summary || '',
				markdown: article.body_markdown || ''
			});
			const nextReaderSummary =
				article.reader_summary && !isGenericLearnPlaceholder(article.reader_summary)
					? article.reader_summary
					: readingAid.readerSummary;

			const signals = inferLearnArticleSearchSignals({
				title: article.title || '',
				summary: article.summary || nextReaderSummary || '',
				bodyMarkdown: article.body_markdown || '',
				categoryName: article.category_name || '',
				subcategoryName: article.subcategory_name || ''
			});
			const chunks = buildLearnArticleChunks({
				title: article.title || '',
				summary: article.summary || nextReaderSummary || '',
				bodyMarkdown: article.body_markdown || '',
				categoryName: article.category_name || '',
				signals
			});

			const { error: updateError } = await supabase
				.from('learn_articles')
				.update(
					buildLearnArticleBackfillUpdate({ article, signals, readingAid, editorUserId, indexOnly })
				)
				.eq('id', article.id);
			if (updateError) throw updateError;

			await syncLearnArticleChunks(supabase, {
				articleId: article.id,
				chunks,
				userId: editorUserId
			});

			processed += 1;
			logger.log(
				`Backfilled article ${processed}: ${article.title || article.id} [${signals.content_type}]`
			);
		}

		if (rows.length < pageSize) break;
		from += pageSize;
	}

	if (indexOnly) {
		logger.log(`Done. Rebuilt embeddings and chunks for ${processed} wiki article(s).`);
		return { processed, reportSync: null };
	}

	const reportSync = await syncSafetyReportToDatabase(supabase, {
		userId: fallbackAuthorUserId
	});
	if (reportSync) {
		logger.log(
			`Synchronized Safer Cycling, Better Messages (${reportSync.articleId}) with ${reportSync.chunkCount} chunks.`
		);
	} else {
		// Even if no author user ID is available to insert a fresh row, ensure any existing
		// Safer Cycling row clears stale geo_state / geo_city values.
		await supabase
			.from('learn_articles')
			.update({
				content_type: 'safety',
				geo_scope: 'global',
				geo_city: null,
				geo_state: null
			})
			.eq('slug', SAFETY_REPORT_SLUG);
		logger.warn(
			'Skipped Safer Cycling, Better Messages DB insert because no author user ID was available.'
		);
	}

	logger.log(`Done. Backfilled ${processed} wiki article(s).`);
	return { processed, reportSync };
}
