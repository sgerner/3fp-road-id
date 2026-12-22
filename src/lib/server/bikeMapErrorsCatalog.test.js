import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import {
	BIKE_MAP_ERRORS_FALLBACK_ID,
	isStaticLearnCatalogFallbackId
} from '#lib/learn/readingAid.js';
import {
	BIKE_MAP_ERRORS_CATEGORY_NAME,
	BIKE_MAP_ERRORS_CATEGORY_SLUG,
	BIKE_MAP_ERRORS_SLUG,
	BIKE_MAP_ERRORS_SOURCE_PATH,
	assertEditableLearnArticle,
	buildBikeMapErrorsCatalogEntry,
	getProtectedArticleErrorMessage,
	isBikeMapErrorsCatalogArticle,
	isProtectedLearnCatalogArticle,
	isProtectedLearnCatalogSlug,
	mergeBikeMapErrorsIntoCatalog,
	mergeStaticLearnCatalogEntries,
	normalizeLearnPayload,
	redirectIfProtectedLearnSlug,
	resolveStaticLearnCatalogEntryBySlugOrId,
	SAFE_PASSING_LAWS_SLUG,
	SAFETY_REPORT_SLUG
} from '#lib/server/learnCatalog.js';
import { searchLearnArticles } from '#lib/server/learnSearch.js';
import { load as loadBikeMapErrorsPage } from '../../routes/learn/bike-map-errors/+page.server.js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '$app/env/private' ||
			specifier === '$app/env/public' ||
			specifier === '$env/dynamic/private' ||
			specifier === '$env/dynamic/public'
		) {
			return { shortCircuit: true, url: 'virtual:bike-map-errors-env' };
		}
		if (specifier === '$app/env') {
			return { shortCircuit: true, url: 'virtual:bike-map-errors-app-env' };
		}
		try {
			return nextResolve(specifier, context);
		} catch (err) {
			if (
				err?.code === 'ERR_MODULE_NOT_FOUND' &&
				(specifier.startsWith('./') ||
					specifier.startsWith('../') ||
					specifier.startsWith('#lib/')) &&
				!path.extname(specifier)
			) {
				return nextResolve(`${specifier}.js`, context);
			}
			throw err;
		}
	},
	load(url, context, nextLoad) {
		if (url === 'virtual:bike-map-errors-env') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const env = {}; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const SUPABASE_SERVICE_ROLE_KEY = "service";'
			};
		}
		if (url === 'virtual:bike-map-errors-app-env') {
			return {
				format: 'module',
				shortCircuit: true,
				source:
					'export const browser = false; export const dev = false; export const building = false;'
			};
		}
		return nextLoad(url, context);
	}
});

const { actions: editArticleActions, load: loadEditArticlePage } =
	await import('../../routes/learn/[slug]/edit/+page.server.js');

const repoRoot = path.resolve(import.meta.dirname, '../../..');

function createEmptyLearnSearchSupabase() {
	const createQuery = () => {
		const chain = {
			select: () => chain,
			eq: () => chain,
			ilike: () => chain,
			or: () => chain,
			in: () => chain,
			lte: () => chain,
			textSearch: () => chain,
			order: () => chain,
			limit: () => chain,
			then: (resolve) => resolve({ data: [], error: null })
		};
		return chain;
	};
	return {
		from: () => createQuery()
	};
}

test('BIKE_MAP_ERRORS_FALLBACK_ID is registered and recognized as a synthetic static catalog ID', () => {
	assert.equal(BIKE_MAP_ERRORS_FALLBACK_ID, '00000000-0000-4000-8000-000000003f92');
	assert.equal(isStaticLearnCatalogFallbackId(BIKE_MAP_ERRORS_FALLBACK_ID), true);
	assert.equal(isStaticLearnCatalogFallbackId(`  ${BIKE_MAP_ERRORS_FALLBACK_ID}  `), true);
});

test('bike-map-errors static catalog entry, ordering, and slug/ID resolution work across Education catalog', () => {
	const entry = buildBikeMapErrorsCatalogEntry();
	assert.equal(entry.card.id, BIKE_MAP_ERRORS_FALLBACK_ID);
	assert.equal(entry.card.slug, BIKE_MAP_ERRORS_SLUG);
	assert.equal(entry.card.title, 'How to spot and report bike map errors');
	assert.equal(entry.card.category_slug, BIKE_MAP_ERRORS_CATEGORY_SLUG);
	assert.equal(entry.card.category_name, BIKE_MAP_ERRORS_CATEGORY_NAME);
	assert.equal(entry.card.import_source_path, BIKE_MAP_ERRORS_SOURCE_PATH);
	assert.ok(entry.chunks.length >= 4, 'creates searchable section chunks');

	const merged = mergeStaticLearnCatalogEntries([], { categorySlug: 'education' });
	assert.deepEqual(
		merged.map((item) => item.slug),
		[SAFETY_REPORT_SLUG, SAFE_PASSING_LAWS_SLUG, BIKE_MAP_ERRORS_SLUG]
	);
	assert.deepEqual(mergeStaticLearnCatalogEntries([], { categorySlug: 'mechanics' }), []);

	const mergedAlone = mergeBikeMapErrorsIntoCatalog([
		{ id: 'db-1', slug: 'existing-guide', category_slug: 'education' }
	]);
	assert.equal(mergedAlone[0].slug, BIKE_MAP_ERRORS_SLUG);
	assert.equal(mergedAlone[1].slug, 'existing-guide');

	assert.equal(resolveStaticLearnCatalogEntryBySlugOrId({ slug: BIKE_MAP_ERRORS_SLUG }), entry);
	assert.equal(
		resolveStaticLearnCatalogEntryBySlugOrId({ id: BIKE_MAP_ERRORS_FALLBACK_ID }),
		entry
	);
});

test('bike-map-errors slug and article are protected from wiki edits and overwrites', async () => {
	assert.equal(isProtectedLearnCatalogSlug(BIKE_MAP_ERRORS_SLUG), true);
	assert.equal(isProtectedLearnCatalogSlug('  BIKE-MAP-ERRORS  '), true);
	assert.equal(isBikeMapErrorsCatalogArticle({ slug: BIKE_MAP_ERRORS_SLUG }), true);
	assert.equal(
		isBikeMapErrorsCatalogArticle({
			slug: 'legacy-map-guide',
			import_source_path: BIKE_MAP_ERRORS_SOURCE_PATH
		}),
		true
	);
	assert.equal(isProtectedLearnCatalogArticle({ slug: BIKE_MAP_ERRORS_SLUG }), true);

	assert.throws(
		() => redirectIfProtectedLearnSlug(BIKE_MAP_ERRORS_SLUG),
		/** @param {any} err */ (err) =>
			err?.status === 303 && err?.location === `/learn/${BIKE_MAP_ERRORS_SLUG}`
	);

	assert.match(getProtectedArticleErrorMessage(BIKE_MAP_ERRORS_SLUG), /bike map errors/i);
	assert.match(
		getProtectedArticleErrorMessage({ import_source_path: BIKE_MAP_ERRORS_SOURCE_PATH }),
		/bike map errors/i
	);

	await assert.rejects(
		() => assertEditableLearnArticle(null, { requestedSlug: BIKE_MAP_ERRORS_SLUG }),
		/** @param {any} err */ (err) => err?.status === 403
	);

	const formData = new FormData();
	formData.set('title', 'Attempted Map Guide Overwrite');
	formData.set('bodyMarkdown', 'Attempted wiki overwrite');
	formData.set('slug', BIKE_MAP_ERRORS_SLUG);
	assert.throws(
		() => normalizeLearnPayload(formData),
		/** @param {any} err */ (err) => err?.status === 403
	);

	// /learn/bike-map-errors/edit redirects on load and returns 403 on POST
	/** @type {any} */
	const stubCookies = { get: () => undefined };
	await assert.rejects(
		() =>
			loadEditArticlePage(
				/** @type {any} */ ({
					params: { slug: BIKE_MAP_ERRORS_SLUG },
					url: new URL('https://3fp.org/learn/bike-map-errors/edit'),
					cookies: stubCookies
				})
			),
		/** @param {any} err */ (err) =>
			err?.status === 303 && err?.location === `/learn/${BIKE_MAP_ERRORS_SLUG}`
	);

	const editActionResult = await editArticleActions.default(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/learn/bike-map-errors/edit', { method: 'POST' }),
			cookies: stubCookies,
			params: { slug: BIKE_MAP_ERRORS_SLUG }
		})
	);
	assert.equal(editActionResult?.status, 403);
	assert.match(String(editActionResult?.data?.error || ''), /bike map errors/i);
});

test('searchLearnArticles matches bike-map-errors for relevant queries in all/education and excludes other categories', async () => {
	const supabase = createEmptyLearnSearchSupabase();

	for (const query of ['bike map', 'OpenStreetMap', 'Philadelphia']) {
		const allResult = await searchLearnArticles({ supabase, query, categorySlug: 'all' });
		assert.ok(
			allResult.articles.some((item) => item.slug === BIKE_MAP_ERRORS_SLUG),
			`Expected "${query}" in category=all to include ${BIKE_MAP_ERRORS_SLUG}`
		);

		const eduResult = await searchLearnArticles({ supabase, query, categorySlug: 'education' });
		assert.ok(
			eduResult.articles.some((item) => item.slug === BIKE_MAP_ERRORS_SLUG),
			`Expected "${query}" in category=education to include ${BIKE_MAP_ERRORS_SLUG}`
		);

		const otherCategoryResult = await searchLearnArticles({
			supabase,
			query,
			categorySlug: 'mechanics'
		});
		assert.equal(
			otherCategoryResult.articles.some((item) => item.slug === BIKE_MAP_ERRORS_SLUG),
			false,
			`Expected "${query}" in category=mechanics to exclude ${BIKE_MAP_ERRORS_SLUG}`
		);
	}
});

test('/learn/bike-map-errors +page.server.js returns route metadata and protected flags for SecondarySectionNav', async () => {
	const data = await loadBikeMapErrorsPage(/** @type {any} */ ({}));
	assert.deepEqual(data, {
		article: {
			slug: BIKE_MAP_ERRORS_SLUG,
			title: 'How to spot and report bike map errors',
			category_slug: BIKE_MAP_ERRORS_CATEGORY_SLUG,
			category_name: BIKE_MAP_ERRORS_CATEGORY_NAME
		},
		isProtectedCatalogArticle: true,
		canEdit: false
	});
});

test('/learn/+page.svelte removes hardcoded mapGuide and /learn/bike-map-errors/+page.svelte declares explicit button semantics', () => {
	const learnPageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(learnPageSource, /\bmapGuide\b/);

	const guidePageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/bike-map-errors/+page.svelte'),
		'utf8'
	);
	assert.match(
		guidePageSource,
		/<button type="button" aria-pressed=\{selected === i\} onclick=\{\(\) => \(selected = i\)\}/
	);
	assert.match(
		guidePageSource,
		/<button type="button" aria-pressed=\{reduced\} onclick=\{\(\) => \(reduced = !reduced\)\}/
	);
});

test('sitemap.xml/+server.js includes /learn/bike-map-errors alongside other static Learn guides', () => {
	const sitemapSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/sitemap.xml/+server.js'),
		'utf8'
	);
	assert.match(sitemapSource, /'\/learn\/safer-cycling-better-messages'/);
	assert.match(sitemapSource, /'\/learn\/safe-passing-laws'/);
	assert.match(sitemapSource, /'\/learn\/bike-map-errors'/);
});

test('bike-map-errors cities.json entries have unique city/state pairs and valid English https URLs', () => {
	const citiesPath = path.join(repoRoot, 'src/routes/learn/bike-map-errors/cities.json');
	const cities = JSON.parse(fs.readFileSync(citiesPath, 'utf8'));
	assert.ok(Array.isArray(cities) && cities.length > 0, 'cities.json should be a non-empty array');

	const legacyHostPattern = /(^|\.)legacy\./i;
	const nonEnglishLocalePathPattern = /^\/(ar|es|zh|fr|vi|ru|pt|ko|ht)(?:-[a-z]{2,4})?(?:\/|$)/i;
	/** @type {Set<string>} */
	const seenCityStates = new Set();

	/**
	 * @param {unknown} value
	 * @param {string} label
	 */
	const assertValidCityUrl = (value, label) => {
		assert.equal(typeof value, 'string', `${label} must be a string`);
		/** @type {URL} */
		let parsed;
		try {
			parsed = new URL(/** @type {string} */ (value));
		} catch (err) {
			assert.fail(`${label} is not a valid URL (${value}): ${err}`);
		}
		assert.equal(parsed.protocol, 'https:', `${label} must use https:// (${value})`);
		assert.ok(parsed.hostname.length > 0, `${label} must have a hostname (${value})`);
		assert.doesNotMatch(
			parsed.hostname,
			legacyHostPattern,
			`${label} must not use a legacy. subdomain (${value})`
		);
		assert.doesNotMatch(
			parsed.pathname,
			nonEnglishLocalePathPattern,
			`${label} must not use a non-English locale path prefix (${value})`
		);
	};

	for (const entry of cities) {
		assert.equal(typeof entry?.city, 'string', 'city must be a string');
		assert.ok(entry.city.trim().length > 0, 'city must be non-empty');
		assert.equal(typeof entry?.state, 'string', `state for ${entry.city} must be a string`);
		assert.match(
			entry.state,
			/^[A-Z]{2}$/,
			`state for ${entry.city} must be a two-letter uppercase code`
		);

		const pairKey = `${entry.city.trim().toLowerCase()}|${entry.state}`;
		assert.equal(
			seenCityStates.has(pairKey),
			false,
			`Duplicate city/state entry: ${entry.city}, ${entry.state}`
		);
		seenCityStates.add(pairKey);

		assertValidCityUrl(entry.url, `${entry.city}, ${entry.state} url`);
		if (entry.portal !== undefined) {
			assertValidCityUrl(entry.portal, `${entry.city}, ${entry.state} portal`);
		}
	}
});
