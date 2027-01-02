<script>
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { browser } from '$app/env';
	import { afterNavigate, replaceState } from '$app/navigation';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import PositionAssignmentBar from '#lib/components/ui/PositionAssignmentBar.svelte';
	import {
		buildLearnCardExcerpt,
		groupCategoryLearnArticles,
		isStaticLearnCatalogFallbackId,
		resolveLearnCardHref
	} from '#lib/learn/readingAid';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import {
		reassignAndOrderLearnArticles,
		reorderListItem,
		restoreControlFocus as restoreSharedControlFocus
	} from '#lib/ui/formControlHelpers';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconArrowUpDown from '@lucide/svelte/icons/arrow-up-down';
	import IconBookOpen from '@lucide/svelte/icons/book-open';
	import IconClock3 from '@lucide/svelte/icons/clock-3';
	import IconLayersThree from '@lucide/svelte/icons/layers';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import { page } from '$app/state';
	import { enhance } from '$app/forms';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import { buildAbsoluteUrl, buildCanonicalUrl, cleanSeoText, limitSeoText } from '#lib/seo';

	/** @type {Record<string, any>} */
	let { data, form } = $props();
	const assistantContext = getAssistantContext();

	$effect(() => {
		return assistantContext.register(() => ({
			mode: 'learn-library',
			categorySlug: data?.category?.slug || '',
			categoryName: data?.category?.name || ''
		}));
	});

	/**
	 * @param {unknown} rawParam
	 * @param {any[]} [subList]
	 * @returns {string}
	 */
	function resolveCategorySubcategoryParam(rawParam, subList = data?.subcategories ?? []) {
		const normalized = String(rawParam ?? '')
			.trim()
			.toLowerCase();
		if (!normalized || normalized === 'all') return 'all';
		const matched = (subList ?? []).find(
			(sub) =>
				String(sub?.slug || '')
					.trim()
					.toLowerCase() === normalized
		);
		if (matched?.slug) return String(matched.slug).trim();
		if (normalized === 'uncategorized' || normalized === 'general') return 'uncategorized';
		if (normalized === 'other-guides') return 'other-guides';
		return 'all';
	}

	/** @type {string} */
	let searchQuery = $state(untrack(() => data?.initialQuery ?? ''));
	/** @type {string} */
	let activeQuery = $state(untrack(() => data?.initialQuery ?? ''));
	/** @type {any[] | null} */
	let serverSearchResults = $state(untrack(() => data?.initialSearchResults ?? null));
	let searching = $state(false);
	let searchError = $state('');
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	let activeSubcategory = $state(
		untrack(
			() =>
				data?.initialSubcategory ||
				resolveCategorySubcategoryParam(page.url?.searchParams?.get('subcategory'))
		)
	);
	/** @type {any} */
	let isReordering = $state(false);
	/** @type {{ slug: string; name: string } | null} */
	let pendingDeleteSubcategory = $state(null);
	/** @type {HTMLElement | null} */
	let deleteTriggerEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let reorderToggleBtnEl = $state(null);
	/** @type {HTMLHeadingElement | null} */
	let categoryHeadingEl = $state(null);
	let deleteDialogOpen = $state(false);
	let deletingSubcategory = $state(false);
	let deleteSubcategoryError = $state('');
	/** @type {(() => void) | null} */
	let resolveDeleteSubmit = null;
	/** @type {SvelteSet<string>} */
	const failedCardCoverUrls = new SvelteSet();

	/** @type {ReturnType<typeof setTimeout> | null} */
	let debounceTimer = null;
	/** @type {AbortController | null} */
	let activeController = null;
	let routerReady = false;

	function clearPendingSearch() {
		if (debounceTimer) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		if (activeController) {
			activeController.abort();
			activeController = null;
		}
	}

	onDestroy(() => {
		clearPendingSearch();
	});

	// SSR-derived category data with optional client-side reorder overrides
	/** @type {any[] | null} */
	let localSubcategories = $state(null);
	/** @type {any[] | null} */
	let localArticles = $state(null);
	/** @type {any} */
	let lastServerData = untrack(() => data);
	let reorderAnnouncement = $state('');

	$effect(() => {
		if (data !== lastServerData) {
			lastServerData = data;
			localSubcategories = null;
			localArticles = null;
			activeSubcategory =
				data?.initialSubcategory ||
				resolveCategorySubcategoryParam(
					page.url?.searchParams?.get('subcategory'),
					data?.subcategories ?? []
				);
		}
	});

	/** @type {any[]} */
	const subcategories = $derived(localSubcategories ?? data?.subcategories ?? []);
	/** @type {any[]} */
	const articles = $derived(localArticles ?? data?.articles ?? []);
	const knownSubcategorySlugs = $derived(
		new Set(subcategories.map((sub) => String(sub?.slug || '').trim()).filter(Boolean))
	);

	const hasSearchFilter = $derived(Boolean(searchQuery.trim()));
	const effectiveSearchQuery = $derived((activeQuery || searchQuery).trim());
	const fullLibrarySearchHref = $derived(
		effectiveSearchQuery ? `/learn?q=${encodeURIComponent(effectiveSearchQuery)}` : '/learn'
	);
	const createCategoryArticleHref = $derived(
		`/learn/new?category=${encodeURIComponent(data.category.slug)}`
	);

	/**
	 * @param {MouseEvent} event
	 */
	function openCreateGuideSignIn(event) {
		event.stopPropagation();
		if (typeof window === 'undefined') return;
		window.dispatchEvent(
			new CustomEvent('open-login', {
				detail: {
					returnTo: createCategoryArticleHref,
					message: `Sign in to create a guide in ${data.category.name}.`
				}
			})
		);
	}
	const reorderableArticles = $derived(
		articles.filter((a) => !isStaticLearnCatalogFallbackId(a.id))
	);

	// Disable manual reordering whenever a search filter is active so filtered views
	// can never overwrite full category order.
	$effect(() => {
		if (hasSearchFilter && isReordering) {
			isReordering = false;
		}
	});

	// Clear any pending subcategory deletion when leaving reorder mode so stale slugs cannot submit.
	$effect(() => {
		if (!isReordering && !deletingSubcategory && (deleteDialogOpen || pendingDeleteSubcategory)) {
			clearPendingDeleteSubcategory();
		}
	});

	/**
	 * @param {string} [nextQuery]
	 * @param {string} [nextSubcategory]
	 */
	function syncCategoryQueryUrl(nextQuery = searchQuery, nextSubcategory = activeSubcategory) {
		if (!browser || !routerReady) return;
		const nextUrl = new URL(window.location.href);
		const trimmed = nextQuery.trim();
		if (trimmed) {
			nextUrl.searchParams.set('q', trimmed);
		} else {
			nextUrl.searchParams.delete('q');
		}
		const normalizedSub = resolveCategorySubcategoryParam(nextSubcategory, subcategories);
		if (normalizedSub && normalizedSub !== 'all') {
			nextUrl.searchParams.set('subcategory', normalizedSub);
		} else {
			nextUrl.searchParams.delete('subcategory');
		}
		if (nextUrl.href !== window.location.href) {
			replaceState(nextUrl, { ...page.state });
		}
	}

	/**
	 * @param {string} nextSubcategory
	 * @param {{ restoreFocus?: boolean }} [options]
	 */
	async function selectSubcategory(nextSubcategory, { restoreFocus = false } = {}) {
		const resolved = resolveCategorySubcategoryParam(nextSubcategory, subcategories);
		activeSubcategory = resolved;
		syncCategoryQueryUrl(searchQuery, resolved);
		if (restoreFocus) {
			await tick();
			searchInputEl?.focus({ preventScroll: true });
		}
	}

	/**
	 * @param {string} trimmedQuery
	 */
	async function runCategorySearch(trimmedQuery) {
		syncCategoryQueryUrl(trimmedQuery, activeSubcategory);
		const controller = new AbortController();
		activeController = controller;
		searching = true;
		searchError = '';

		try {
			const params = new URLSearchParams({
				q: trimmedQuery,
				categorySlug: data.category.slug,
				limit: '80'
			});
			const response = await fetch(`/api/learn/search?${params.toString()}`, {
				signal: controller.signal
			});
			const payload = await response.json().catch(() => ({}));
			if (activeController !== controller) return;
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to search this category right now.');
			}
			serverSearchResults = Array.isArray(payload?.articles) ? payload.articles : [];
			activeQuery = payload?.query ?? trimmedQuery;
		} catch (err) {
			if (err?.name === 'AbortError') return;
			if (activeController === controller) {
				searchError = err?.message || 'Unable to search this category right now.';
			}
		} finally {
			if (activeController === controller) {
				searching = false;
				activeController = null;
			}
		}
	}

	/**
	 * @param {string} nextValue
	 */
	function handleCategorySearchInput(nextValue) {
		searchQuery = nextValue;
		clearPendingSearch();

		const trimmed = nextValue.trim();
		if (!trimmed) {
			searching = false;
			searchError = '';
			activeQuery = '';
			serverSearchResults = null;
			syncCategoryQueryUrl('');
			return;
		}

		if (isReordering) {
			isReordering = false;
		}

		searching = true;
		searchError = '';
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			void runCategorySearch(trimmed);
		}, 250);
	}

	async function clearCategorySearch() {
		clearPendingSearch();
		searchQuery = '';
		searching = false;
		searchError = '';
		activeQuery = '';
		serverSearchResults = null;
		syncCategoryQueryUrl('');
		await tick();
		searchInputEl?.focus({ preventScroll: true });
	}

	onMount(() => {
		routerReady = true;
		const urlSubcategory = resolveCategorySubcategoryParam(
			new URL(window.location.href).searchParams.get('subcategory'),
			subcategories
		);
		if (urlSubcategory !== activeSubcategory) {
			activeSubcategory = urlSubcategory;
		}
	});

	afterNavigate(() => {
		routerReady = true;
		const urlSubcategory = resolveCategorySubcategoryParam(
			page.url.searchParams.get('subcategory'),
			subcategories
		);
		if (urlSubcategory !== activeSubcategory) {
			activeSubcategory = urlSubcategory;
		}
		const urlQuery = page.url.searchParams.get('q') ?? '';
		if (urlQuery !== searchQuery) {
			searchQuery = urlQuery;
			if (!urlQuery.trim()) {
				clearPendingSearch();
				searching = false;
				searchError = '';
				activeQuery = '';
				serverSearchResults = null;
			} else if (data?.initialQuery === urlQuery && data?.initialSearchResults) {
				clearPendingSearch();
				searching = false;
				searchError = '';
				activeQuery = urlQuery;
				serverSearchResults = data.initialSearchResults;
			} else {
				handleCategorySearchInput(urlQuery);
			}
		}
	});

	/** @type {any[]} */
	const filteredArticles = $derived.by(() => {
		if (!hasSearchFilter) return articles;
		if (serverSearchResults !== null) return serverSearchResults;
		return articles;
	});

	/** @type {any[]} */
	const catalogGroups = $derived(
		groupCategoryLearnArticles(articles, subcategories, { canEdit: Boolean(data.canEdit) })
	);

	/** @type {any[]} */
	const groups = $derived(
		groupCategoryLearnArticles(filteredArticles, subcategories, { canEdit: Boolean(data.canEdit) })
	);

	const showGeneralFilter = $derived(
		articles.some((article) => !String(article?.subcategory_slug || '').trim()) ||
			activeSubcategory === 'uncategorized' ||
			Boolean(data.canEdit) ||
			groups.some((g) => g.id === 'uncategorized' && g.articles.length > 0)
	);

	const hasFallbackGroup = $derived(
		catalogGroups.some((g) => g.isFallback && g.articles.length > 0) ||
			groups.some((g) => g.isFallback && g.articles.length > 0) ||
			activeSubcategory === 'other-guides'
	);

	const subcategoryCounts = $derived.by(() => {
		/** @type {Record<string, number>} */
		const counts = {
			all: filteredArticles.length,
			uncategorized: 0,
			'other-guides': 0
		};
		for (const sub of subcategories) {
			if (sub?.slug) counts[sub.slug] = 0;
		}
		for (const article of filteredArticles) {
			const rawSlug = String(article?.subcategory_slug || '').trim();
			if (!rawSlug) {
				counts.uncategorized += 1;
			} else if (knownSubcategorySlugs.has(rawSlug)) {
				counts[rawSlug] = (counts[rawSlug] ?? 0) + 1;
			} else {
				counts['other-guides'] += 1;
			}
		}
		return counts;
	});

	/** @type {any[]} */
	const visibleGroups = $derived(
		activeSubcategory === 'all'
			? groups.filter(
					(g) => g.articles.length > 0 || (!hasSearchFilter && data.canEdit && g.subcategory)
				)
			: groups.filter(
					(g) =>
						g.id === activeSubcategory &&
						(g.articles.length > 0 || (!hasSearchFilter && data.canEdit && g.subcategory))
				)
	);

	/** @type {number} */
	const totalArticles = $derived(articles.length);
	/** @type {number} */
	const totalSubcategories = $derived(subcategories.length);
	const totalCategoryMatches = $derived(filteredArticles.length);
	const visibleArticleCount = $derived(
		visibleGroups.reduce((sum, group) => sum + (group.articles?.length ?? 0), 0)
	);
	const activeSubcategoryLabel = $derived.by(() => {
		if (activeSubcategory === 'all') return data.category.name;
		if (activeSubcategory === 'uncategorized') return 'General';
		if (activeSubcategory === 'other-guides') return 'Other guides';
		return subcategories.find((sub) => sub.slug === activeSubcategory)?.name || activeSubcategory;
	});

	const matchingSiblingGroupLabels = $derived.by(() => {
		if (!hasSearchFilter || activeSubcategory === 'all') return [];
		/** @type {string[]} */
		const labels = [];
		if (activeSubcategory !== 'uncategorized' && (subcategoryCounts.uncategorized ?? 0) > 0) {
			labels.push('General');
		}
		for (const sub of subcategories) {
			if (sub?.slug && sub.slug !== activeSubcategory && (subcategoryCounts[sub.slug] ?? 0) > 0) {
				labels.push(sub.name || sub.slug);
			}
		}
		if (activeSubcategory !== 'other-guides' && (subcategoryCounts['other-guides'] ?? 0) > 0) {
			labels.push('Other guides');
		}
		return labels;
	});

	const searchStatusText = $derived.by(() => {
		if (!hasSearchFilter) return '';
		if (searching) return `Searching ${activeSubcategoryLabel}…`;
		if (searchError) return searchError;
		const queryClause = activeQuery ? ` for “${activeQuery}”` : '';
		if (activeSubcategory !== 'all') {
			return `${visibleArticleCount} ${visibleArticleCount === 1 ? 'result' : 'results'} in ${activeSubcategoryLabel}${queryClause} · ${totalCategoryMatches} ${totalCategoryMatches === 1 ? 'match' : 'matches'} across all ${data.category.name}`;
		}
		return `${totalCategoryMatches} ${totalCategoryMatches === 1 ? 'result' : 'results'} in ${data.category.name}${queryClause}`;
	});

	const categoryFilterKey = $derived(
		`${hasSearchFilter ? activeQuery : ''}|${activeSubcategory}|${searching ? '1' : '0'}|${searchError}`
	);
	const categoryStatusMessage = $derived.by(() => {
		if (searching) return '';
		if (searchError) return searchError;
		if (hasSearchFilter) {
			const queryClause = activeQuery ? ` for “${activeQuery}”` : '';
			if (activeSubcategory !== 'all') {
				const categoryClause = `${totalCategoryMatches} ${totalCategoryMatches === 1 ? 'match' : 'matches'} across all ${data.category.name}`;
				return `${visibleArticleCount} ${visibleArticleCount === 1 ? 'result' : 'results'} in ${activeSubcategoryLabel}${queryClause}. ${categoryClause}.`;
			}
			if (visibleArticleCount === 0) {
				return `0 results in ${data.category.name}${queryClause}. No articles found.`;
			}
			return `${visibleArticleCount} ${visibleArticleCount === 1 ? 'result' : 'results'} in ${data.category.name}${queryClause}`;
		}
		if (visibleArticleCount === 0) {
			return `0 guides in ${activeSubcategoryLabel}. No articles found.`;
		}
		return `${visibleArticleCount} ${visibleArticleCount === 1 ? 'guide' : 'guides'} in ${activeSubcategoryLabel}`;
	});

	/**
	 * @param {any} value
	 */
	function formatDate(value) {
		if (!value) return '';
		return new Date(value).toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		});
	}

	const sectionOptions = $derived([
		{ value: '', label: 'General' },
		...subcategories.map((sub) => ({ value: sub.slug, label: sub.name }))
	]);

	/**
	 * @param {any} article
	 */
	function getArticleSectionOptions(article) {
		const slug = String(article?.subcategory_slug || '').trim();
		if (!slug || knownSubcategorySlugs.has(slug)) return sectionOptions;
		return [
			...sectionOptions,
			{
				value: slug,
				label: `Other (${article?.subcategory_name || slug})`
			}
		];
	}

	function restoreControlFocus(focusKey) {
		return restoreSharedControlFocus(focusKey, { wait: tick });
	}

	function clearPendingDeleteSubcategory() {
		deleteDialogOpen = false;
		pendingDeleteSubcategory = null;
		deleteTriggerEl = null;
	}

	/**
	 * @returns {HTMLElement | null}
	 */
	function resolvePostDeleteFocusTarget() {
		if (reorderToggleBtnEl && reorderToggleBtnEl.isConnected && !reorderToggleBtnEl.disabled) {
			return reorderToggleBtnEl;
		}
		if (categoryHeadingEl && categoryHeadingEl.isConnected) {
			return categoryHeadingEl;
		}
		return null;
	}

	/**
	 * @param {{ slug: string; name: string }} sub
	 * @param {MouseEvent} event
	 */
	function openDeleteSubcategoryDialog(sub, event) {
		if (!isReordering || deletingSubcategory) return;
		deleteSubcategoryError = '';
		pendingDeleteSubcategory = {
			slug: String(sub.slug || '').trim(),
			name: String(sub.name || sub.slug || '').trim()
		};
		deleteTriggerEl =
			event.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		deleteDialogOpen = true;
	}

	/** @returns {Promise<void>} */
	function confirmDeleteSubcategory() {
		if (!pendingDeleteSubcategory || !isReordering || deletingSubcategory) {
			clearPendingDeleteSubcategory();
			return Promise.resolve();
		}
		const targetSlug = pendingDeleteSubcategory.slug;
		const slugInput = document.getElementById('delete-subcategory-slug');
		if (slugInput instanceof HTMLInputElement) slugInput.value = targetSlug;
		const deleteForm = document.getElementById('delete-subcategory-form');
		if (!(deleteForm instanceof HTMLFormElement)) {
			clearPendingDeleteSubcategory();
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			resolveDeleteSubmit = resolve;
			try {
				deleteForm.requestSubmit();
			} catch (err) {
				resolveDeleteSubmit = null;
				clearPendingDeleteSubcategory();
				resolve();
				throw err;
			}
			// If enhance did not synchronously consume the submit event, resolve so the dialog never stays stuck busy.
			if (!deletingSubcategory && resolveDeleteSubmit === resolve) {
				resolveDeleteSubmit = null;
				clearPendingDeleteSubcategory();
				resolve();
			}
		});
	}

	function enterReorderMode() {
		if (hasSearchFilter) return;
		deleteSubcategoryError = '';
		activeSubcategory = 'all';
		syncCategoryQueryUrl(searchQuery, 'all');
		isReordering = true;
		reorderAnnouncement =
			'Reorder mode active. Use Position, Section, Move up, and Move down controls to organize guides and subcategories.';
	}

	function exitReorderMode() {
		clearPendingDeleteSubcategory();
		isReordering = false;
		reorderAnnouncement = 'Exited reorder mode.';
	}

	function moveSubcategory(slug, targetIndex, focusKey = '') {
		if (hasSearchFilter) return;
		const fromIndex = subcategories.findIndex((sub) => sub.slug === slug);
		if (fromIndex === -1) return;
		const nextOrder = reorderListItem(subcategories, fromIndex, targetIndex).map((sub, idx) => ({
			...sub,
			sort_order: idx
		}));
		localSubcategories = nextOrder;
		const movedIndex = nextOrder.findIndex((sub) => sub.slug === slug);
		const movedSub = nextOrder[movedIndex];
		if (movedSub) {
			reorderAnnouncement = `Moved section ${movedSub.name} to position ${movedIndex + 1} of ${nextOrder.length}.`;
		}
		const subPayloadEl = document.getElementById('reorder-subcategories-payload');
		if (subPayloadEl instanceof HTMLInputElement) {
			subPayloadEl.value = JSON.stringify(
				nextOrder.map((s) => ({ id: s.slug, sort_order: s.sort_order }))
			);
		}
		const subFormEl = document.getElementById('reorder-subcategories-form');
		if (subFormEl instanceof HTMLFormElement) subFormEl.requestSubmit();
		void restoreControlFocus(focusKey);
	}

	function moveArticleInSection(articleId, targetIndex, focusKey = '') {
		if (hasSearchFilter) return;
		const fallbackArticles = articles.filter((a) => isStaticLearnCatalogFallbackId(a.id));
		const result = reassignAndOrderLearnArticles(reorderableArticles, subcategories, {
			articleId,
			targetIndex
		});
		if (!result.movedArticle) return;
		localArticles = [...fallbackArticles, ...result.articles];
		reorderAnnouncement = `Moved ${result.movedArticle.title} to position ${result.position} of ${result.sectionCount}.`;
		const articlesPayloadEl = document.getElementById('reorder-articles-payload');
		if (articlesPayloadEl instanceof HTMLInputElement) {
			articlesPayloadEl.value = JSON.stringify(result.payload);
		}
		const articlesFormEl = document.getElementById('reorder-articles-form');
		if (articlesFormEl instanceof HTMLFormElement) articlesFormEl.requestSubmit();
		void restoreControlFocus(focusKey);
	}

	function assignSubcategory(articleId, subcategorySlug, focusKey = '') {
		if (hasSearchFilter) return;
		const fallbackArticles = articles.filter((a) => isStaticLearnCatalogFallbackId(a.id));
		const result = reassignAndOrderLearnArticles(reorderableArticles, subcategories, {
			articleId,
			targetSubcategorySlug: subcategorySlug
		});
		if (!result.movedArticle) return;
		localArticles = [...fallbackArticles, ...result.articles];
		const sectionLabel = result.sectionSlug
			? subcategories.find((sub) => sub.slug === result.sectionSlug)?.name || result.sectionSlug
			: 'General';
		reorderAnnouncement = `Moved ${result.movedArticle.title} to ${sectionLabel}, position ${result.position} of ${result.sectionCount}.`;
		const articlesPayloadEl = document.getElementById('reorder-articles-payload');
		if (articlesPayloadEl instanceof HTMLInputElement) {
			articlesPayloadEl.value = JSON.stringify(result.payload);
		}
		const articlesFormEl = document.getElementById('reorder-articles-form');
		if (articlesFormEl instanceof HTMLFormElement) articlesFormEl.requestSubmit();
		void restoreControlFocus(focusKey);
	}
	const seoTitle = $derived(cleanSeoText(data.category.name || 'Learn Category'));
	const seoDescription = $derived(
		limitSeoText(
			data.category.description ||
				`Browse ${seoTitle} guides in the 3 Feet Please knowledge library.`,
			165
		)
	);
	const seoCanonical = $derived(buildCanonicalUrl(page.url, ['q', 'subcategory']));
	const seoStructuredData = $derived.by(() => {
		const breadcrumbs = {
			'@context': 'https://schema.org',
			'@type': 'BreadcrumbList',
			itemListElement: [
				{
					'@type': 'ListItem',
					position: 1,
					name: 'Learn',
					item: buildAbsoluteUrl(page.url.origin, '/learn')
				},
				{
					'@type': 'ListItem',
					position: 2,
					name: seoTitle,
					item: seoCanonical
				}
			]
		};
		const collection = {
			'@context': 'https://schema.org',
			'@type': 'CollectionPage',
			name: seoTitle,
			description: seoDescription,
			url: seoCanonical,
			mainEntity: {
				'@type': 'ItemList',
				numberOfItems: articles.length,
				itemListElement: articles.map((article, index) => ({
					'@type': 'ListItem',
					position: index + 1,
					name: article.title,
					url: buildAbsoluteUrl(page.url.origin, `/learn/${article.slug}`)
				}))
			}
		};
		return [breadcrumbs, collection];
	});
</script>

<SeoHead
	title={`${seoTitle} · Learn · 3 Feet Please`}
	description={seoDescription}
	canonicalUrl={seoCanonical}
	structuredData={seoStructuredData}
/>

<!-- ── Article card snippet ───────────────────────────────────────────── -->
{#snippet subcategoryFilterButton(filterId, label, count)}
	{@const isActive = activeSubcategory === filterId}
	<button
		type="button"
		aria-pressed={isActive}
		class="group inline-flex min-h-9 items-center gap-2.5 py-1.5 pr-2 pl-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11 {isActive
			? 'bg-primary-500 text-surface-950'
			: 'bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950'}"
		onclick={() => selectSubcategory(filterId)}
	>
		<span>{label}</span>
		<span
			class="inline-flex h-5 min-w-5 items-center justify-center px-1 text-xs font-black tabular-nums transition {isActive
				? count > 0
					? 'bg-surface-950 text-primary-500'
					: 'text-surface-950'
				: count > 0
					? 'bg-primary-500 text-surface-950 group-hover:bg-surface-950 group-hover:text-primary-500'
					: 'text-surface-300 group-hover:text-surface-950'}"
		>
			{count}
		</span>
	</button>
{/snippet}

{#snippet articleCard(article, index = 0, sectionCount = 1, displayIndex = index)}
	<div
		class="group bg-surface-950 text-surface-50 border-surface-800 hover:bg-primary-500 hover:text-surface-950 relative flex h-full flex-col justify-between border-2 transition"
	>
		<a
			href={resolveLearnCardHref(article, hasSearchFilter && serverSearchResults !== null)}
			class="focus-visible:outline-primary-500 flex flex-1 flex-col justify-between hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
		>
			{#if article.cover_image_url && !failedCardCoverUrls.has(article.cover_image_url)}
				<div class="border-surface-800 aspect-[16/9] overflow-hidden border-b-2">
					<img
						class="h-full w-full object-cover"
						src={optimizedImageUrl(article.cover_image_url, {
							width: 768,
							height: 432,
							quality: 64
						})}
						alt={article.title}
						loading="lazy"
						decoding="async"
						use:watchImageError={() => failedCardCoverUrls.add(article.cover_image_url)}
					/>
				</div>
			{/if}
			<div class="flex flex-1 flex-col justify-between gap-6 p-6">
				<div class="flex flex-col gap-3">
					<span
						class="text-tertiary-500 group-hover:text-secondary-500 text-3xl leading-none font-black italic tabular-nums"
					>
						{String(displayIndex + 1).padStart(2, '0')}
					</span>
					<h3
						class="text-surface-50! group-hover:text-surface-950! m-0 text-xl leading-tight font-black uppercase sm:text-2xl"
					>
						{article.title}
					</h3>
					{#if hasSearchFilter && serverSearchResults !== null && article.matched_snippet}
						{#if article.matched_heading && article.matched_heading.toLowerCase() !== 'overview'}
							<p
								class="text-tertiary-500 group-hover:text-surface-950 m-0 text-xs font-bold tracking-[0.18em] uppercase"
							>
								Section · {article.matched_heading}
							</p>
						{/if}
						<p
							class="text-surface-300 group-hover:text-surface-950 m-0 line-clamp-3 text-sm leading-relaxed"
						>
							{article.matched_snippet}
						</p>
					{:else}
						<p
							class="text-surface-300 group-hover:text-surface-950 m-0 line-clamp-3 text-sm leading-relaxed"
						>
							{buildLearnCardExcerpt(article)}
						</p>
					{/if}
				</div>
				<div
					class="border-surface-800 group-hover:border-surface-950/30 flex items-center justify-between gap-3 border-t pt-4 text-xs font-bold tracking-wider uppercase"
				>
					<div class="flex items-center gap-1.5">
						<IconClock3 class="h-4 w-4" />
						{formatDate(article.updated_at)}
					</div>
					<span class="inline-flex items-center gap-1.5 font-black">
						Read
						<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
					</span>
				</div>
			</div>
		</a>

		<!-- Reorder controls (Position, Section, Move up / Move down) -->
		{#if isReordering && !isStaticLearnCatalogFallbackId(article.id)}
			<div class="border-surface-800 bg-surface-900 text-surface-50 border-t-2 p-3">
				<PositionAssignmentBar
					itemLabel={article.title}
					{index}
					count={sectionCount}
					groups={getArticleSectionOptions(article)}
					groupValue={article.subcategory_slug ?? ''}
					groupLabel="Section"
					focusKey={`article-${article.id}`}
					onPositionChange={(targetIdx, fk) => moveArticleInSection(article.id, targetIdx, fk)}
					onGroupChange={(nextSlug, fk) => assignSubcategory(article.id, nextSlug, fk)}
				/>
			</div>
		{/if}
	</div>
{/snippet}

<div class="flex min-w-0 flex-col">
	<!-- ═══════════════════════════════════════════════
	     COMPACT ASPHALT DIRECTORY HEADER
	═══════════════════════════════════════════════ -->
	<header class="bg-surface-950 text-surface-50 border-surface-800 border-b-2">
		<div
			class="border-primary-500 flex min-w-0 flex-col gap-3 border-l-4 px-4 py-4 sm:px-10 sm:py-6 lg:px-14 lg:py-7"
		>
			<div class="flex flex-wrap items-center justify-between gap-2">
				<p
					class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.2em] uppercase"
				>
					<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
					<span>Topic collection</span>
				</p>

				<div class="flex flex-wrap items-center gap-2">
					<span
						class="border-primary-500 text-primary-500 bg-surface-900 inline-flex items-center gap-1.5 border px-2 py-0.5 text-xs font-black tracking-wider uppercase tabular-nums"
					>
						<IconBookOpen class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
						<span>
							{String(totalArticles).padStart(2, '0')}
							{totalArticles === 1 ? 'guide' : 'guides'}
						</span>
					</span>
					{#if totalSubcategories > 0}
						<span
							class="border-surface-500 text-surface-200 bg-surface-900 inline-flex items-center gap-1.5 border px-2 py-0.5 text-xs font-black tracking-wider uppercase tabular-nums"
						>
							<IconLayersThree class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
							<span>
								{String(totalSubcategories).padStart(2, '0')}
								{totalSubcategories === 1 ? 'subcategory' : 'subcategories'}
							</span>
						</span>
					{/if}
				</div>
			</div>

			<div class="flex min-w-0 flex-col gap-1.5">
				<h1
					bind:this={categoryHeadingEl}
					tabindex="-1"
					class="text-surface-50! m-0 min-w-0 text-2xl leading-[0.94] font-black tracking-[-0.03em] text-balance wrap-anywhere uppercase italic sm:text-4xl lg:text-5xl"
				>
					{data.category.name}
				</h1>
				<p class="text-surface-300 m-0 max-w-2xl text-xs leading-snug font-medium sm:text-base">
					{data.category.description ||
						'Guides, references, and community-edited resources for this topic area.'}
				</p>
			</div>

			{#if data.canEdit}
				<div
					class="border-surface-800 flex flex-wrap items-start gap-2 border-t pt-3"
					role="group"
					aria-label="Category editor actions"
				>
					<button
						bind:this={reorderToggleBtnEl}
						type="button"
						disabled={hasSearchFilter}
						aria-disabled={hasSearchFilter}
						aria-pressed={isReordering}
						title={hasSearchFilter ? 'Clear search filter before reordering content' : undefined}
						class="focus-visible:outline-primary-500 inline-flex min-h-9 items-center justify-center gap-2 border-2 px-3.5 py-1.5 text-xs font-black tracking-[0.16em] uppercase transition focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 {isReordering
							? 'bg-primary-500 border-primary-500 text-surface-950'
							: 'border-surface-500 bg-surface-900 text-surface-50 enabled:hover:border-primary-500 enabled:hover:text-primary-500'}"
						onclick={isReordering ? exitReorderMode : enterReorderMode}
					>
						<IconArrowUpDown class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
						<span>
							{hasSearchFilter
								? 'Clear search to reorder'
								: isReordering
									? 'Done reordering'
									: 'Reorder content'}
						</span>
					</button>

					<details
						open={Boolean(form?.error && !deleteSubcategoryError)}
						class="border-surface-500 bg-surface-900 text-surface-50 min-w-0 border-2"
					>
						<summary
							class="hover:text-primary-500 flex min-h-9 cursor-pointer list-none items-center gap-2 px-3.5 py-1.5 text-xs font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden"
						>
							<IconSparkles class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
							<span>Add subcategory</span>
						</summary>
						<div class="border-surface-800 bg-surface-950 border-t-2 p-3">
							<form
								method="POST"
								action="?/createSubcategory"
								use:enhance
								class="flex max-w-md flex-col gap-2 sm:flex-row"
							>
								<input
									type="text"
									name="name"
									aria-label="New subcategory name"
									class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus-visible:outline-primary-500 h-11 w-full border-2 px-3 text-sm font-bold focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
									placeholder="e.g. Response Templates"
									required
								/>
								<button
									type="submit"
									class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex h-11 shrink-0 items-center justify-center gap-1.5 px-4 text-xs font-black tracking-wider uppercase transition"
								>
									<IconPlus class="h-4 w-4 shrink-0" aria-hidden="true" />
									<span>Add</span>
								</button>
							</form>
							{#if form?.error && !deleteSubcategoryError}
								<p
									class="bg-tertiary-500 text-surface-950 m-0 mt-2 px-3 py-2 text-xs font-bold"
									role="alert"
								>
									{form.error}
								</p>
							{/if}
						</div>
					</details>
				</div>
				{#if deleteSubcategoryError}
					<p class="bg-tertiary-500 text-surface-950 m-0 px-3 py-2 text-xs font-bold" role="alert">
						{deleteSubcategoryError}
					</p>
				{/if}
			{/if}
		</div>
	</header>

	<!-- ═══════════════════════════════════════════════
	     COMPACT SEARCH TOOLBAR
	═══════════════════════════════════════════════ -->
	<div
		class="bg-surface-900 text-surface-50 border-surface-800 sticky top-[var(--app-header-height)] z-10 flex flex-col gap-2 border-b-2 px-4 py-3 sm:px-10 lg:px-14"
	>
		<div class="flex items-center gap-2">
			<label class="relative block min-w-0 flex-1">
				<span
					class="text-surface-400 pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
					aria-hidden="true"
				>
					<IconSearch class="h-4 w-4" />
				</span>
				<input
					bind:this={searchInputEl}
					value={searchQuery}
					oninput={(event) => handleCategorySearchInput(event.currentTarget.value)}
					class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 h-11 w-full border-2 pr-4 pl-10 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
					type="search"
					placeholder={`Search ${data.category.name} guides…`}
					aria-label={`Search ${data.category.name} guides`}
				/>
			</label>
			{#if hasSearchFilter}
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 h-11 shrink-0 px-4 text-xs font-black tracking-wide uppercase transition"
					onclick={clearCategorySearch}
				>
					Reset
				</button>
			{/if}
		</div>
		{#if hasSearchFilter}
			<p class="text-tertiary-300 m-0 text-xs font-black tracking-wider uppercase">
				{searchStatusText}
			</p>
		{/if}
		<LiveStatusRegion
			message={categoryStatusMessage}
			announceKey={categoryFilterKey}
			busy={searching}
		/>
	</div>

	<!-- ═══════════════════════════════════════════════
	     SUBCATEGORY FILTER BAND
	═══════════════════════════════════════════════ -->
	{#if subcategories.length > 0 || hasFallbackGroup || activeSubcategory !== 'all'}
		<div
			class="bg-secondary-500 text-surface-50 border-surface-800 border-b-2 px-4 py-4 sm:px-10 sm:py-5 lg:px-14"
		>
			<div
				class="flex flex-wrap items-center gap-2"
				role="group"
				aria-label="Filter by subcategory"
			>
				{@render subcategoryFilterButton('all', 'All', subcategoryCounts.all ?? 0)}
				{#if showGeneralFilter}
					{@render subcategoryFilterButton(
						'uncategorized',
						'General',
						subcategoryCounts.uncategorized ?? 0
					)}
				{/if}
				{#each subcategories as sub (sub.slug)}
					{@render subcategoryFilterButton(sub.slug, sub.name, subcategoryCounts[sub.slug] ?? 0)}
				{/each}
				{#if hasFallbackGroup}
					{@render subcategoryFilterButton(
						'other-guides',
						'Other guides',
						subcategoryCounts['other-guides'] ?? 0
					)}
				{/if}
			</div>
		</div>
	{/if}

	<!-- ═══════════════════════════════════════════════
	     REORDER HINT BANNER
	═══════════════════════════════════════════════ -->
	{#if isReordering}
		<div
			class="bg-tertiary-500 text-surface-950 flex items-center gap-3 px-6 py-4 text-sm font-bold sm:px-10 lg:px-14"
		>
			<IconArrowUpDown class="h-5 w-5 shrink-0" aria-hidden="true" />
			<span>
				Choose a <strong>Position</strong> or <strong>Section</strong>, or activate
				<strong>Move up</strong> and <strong>Move down</strong> on any guide card or subcategory header
				to update order immediately.
			</span>
		</div>
	{/if}

	<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
		{reorderAnnouncement}
	</p>

	<!-- ═══════════════════════════════════════════════
	     ARTICLE GROUPS
	═══════════════════════════════════════════════ -->
	<div
		class="bg-surface-950 flex flex-col gap-12 px-4 py-5 sm:gap-16 sm:px-10 sm:py-10 lg:px-14 lg:py-12"
	>
		{#if isReordering && !hasSearchFilter && activeSubcategory === 'all'}
			{@const pinnedGeneralArticles = articles.filter(
				(a) => !a.subcategory_slug && isStaticLearnCatalogFallbackId(a.id)
			)}
			{@const generalArticles = reorderableArticles.filter((a) => !a.subcategory_slug)}
			{@const unmatchedReorderArticles = reorderableArticles.filter(
				(a) => a.subcategory_slug && !knownSubcategorySlugs.has(String(a.subcategory_slug).trim())
			)}
			{@const showReorderGeneralHeader =
				subcategories.length > 0 || unmatchedReorderArticles.length > 0}
			<section
				class="flex flex-col gap-6"
				aria-labelledby={showReorderGeneralHeader ? 'reorder-section-general' : undefined}
				aria-label={showReorderGeneralHeader ? undefined : `${data.category.name} guides`}
			>
				{#if showReorderGeneralHeader}
					<div class="border-surface-50 flex items-center gap-4 border-b-2 pb-4">
						<span class="bg-primary-500 h-4 w-4 shrink-0" aria-hidden="true"></span>
						<div>
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Category
							</p>
							<h2
								id="reorder-section-general"
								class="text-surface-50! m-0 text-3xl font-black uppercase italic sm:text-4xl"
							>
								General
							</h2>
						</div>
					</div>
				{/if}
				{#if pinnedGeneralArticles.length > 0 || generalArticles.length > 0}
					<div class="grid gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
						{#each pinnedGeneralArticles as article, pinnedIdx (article.id)}
							{@render articleCard(article, pinnedIdx, pinnedGeneralArticles.length, pinnedIdx)}
						{/each}
						{#each generalArticles as article, idx (article.id)}
							{@render articleCard(
								article,
								idx,
								generalArticles.length,
								pinnedGeneralArticles.length + idx
							)}
						{/each}
					</div>
				{:else}
					<div
						class="border-surface-700 bg-surface-900 text-surface-300 border-2 p-6 text-sm font-bold"
					>
						No guides in General. Select General in any guide's Section menu to move it here.
					</div>
				{/if}
			</section>

			{#if subcategories.length > 0}
				<div class="flex flex-col gap-16">
					{#each subcategories as sub, subIndex (sub.slug)}
						{@const artItems = reorderableArticles.filter((a) => a.subcategory_slug === sub.slug)}
						{@const isEmpty = artItems.length === 0}
						<section class="flex flex-col gap-6" aria-labelledby={`reorder-section-${sub.slug}`}>
							<div
								class="border-surface-50 flex flex-wrap items-end justify-between gap-4 border-b-2 pb-4"
							>
								<div class="flex items-center gap-4">
									<span class="bg-tertiary-500 h-4 w-4 shrink-0" aria-hidden="true"></span>
									<div>
										<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
											Subcategory
										</p>
										<h2
											id={`reorder-section-${sub.slug}`}
											class="text-surface-50! m-0 text-3xl font-black uppercase italic sm:text-4xl"
										>
											{sub.name}
										</h2>
									</div>
								</div>

								<div class="flex flex-wrap items-end gap-3">
									<PositionAssignmentBar
										itemLabel={sub.name}
										index={subIndex}
										count={subcategories.length}
										positionLabel="Section position"
										focusKey={`subcategory-${sub.slug}`}
										onPositionChange={(targetIdx, fk) => moveSubcategory(sub.slug, targetIdx, fk)}
									/>

									{#if isEmpty}
										<button
											type="button"
											class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 focus-visible:outline-primary-500 inline-flex min-h-9 min-w-9 items-center justify-center gap-2 px-4 text-xs font-black tracking-wider uppercase transition focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											aria-label={`Delete empty subcategory ${sub.name}`}
											onclick={(event) => openDeleteSubcategoryDialog(sub, event)}
										>
											<IconTrash2 class="h-4 w-4" aria-hidden="true" />
											<span>Delete</span>
										</button>
									{/if}
								</div>
							</div>

							{#if artItems.length > 0}
								<div class="grid gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
									{#each artItems as article, idx (article.id)}
										{@render articleCard(article, idx, artItems.length)}
									{/each}
								</div>
							{:else}
								<div
									class="border-surface-700 bg-surface-900 text-surface-300 border-2 p-6 text-sm font-bold"
								>
									No guides in {sub.name}. Select {sub.name} in any guide's Section menu to move it here.
								</div>
							{/if}
						</section>
					{/each}
				</div>
			{/if}

			{#if unmatchedReorderArticles.length > 0}
				<section class="flex flex-col gap-6" aria-labelledby="reorder-section-other-guides">
					<div class="border-surface-50 flex items-center gap-4 border-b-2 pb-4">
						<span class="bg-tertiary-500 h-4 w-4 shrink-0" aria-hidden="true"></span>
						<div>
							<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
								Additional guides
							</p>
							<h2
								id="reorder-section-other-guides"
								class="text-surface-50! m-0 text-3xl font-black uppercase italic sm:text-4xl"
							>
								Other guides
							</h2>
						</div>
					</div>
					<div class="grid gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
						{#each unmatchedReorderArticles as article, idx (article.id)}
							{@render articleCard(article, idx, unmatchedReorderArticles.length)}
						{/each}
					</div>
				</section>
			{/if}
		{:else}
			<!-- ── Normal / filtered view ── -->
			{#each visibleGroups as group, groupIndex (group.id)}
				{@const showGroupHeader = group.showHeader !== false}
				<section
					class="flex flex-col gap-6"
					aria-labelledby={showGroupHeader ? `category-group-${group.id}` : undefined}
					aria-label={showGroupHeader ? undefined : `${data.category.name} guides`}
				>
					{#if showGroupHeader}
						<div class="border-surface-50 flex items-end justify-between gap-4 border-b-2 pb-4">
							<div class="flex items-center gap-4">
								<span
									class="bg-tertiary-500 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center text-lg font-black italic tabular-nums"
									aria-hidden="true"
								>
									{String(groupIndex + 1).padStart(2, '0')}
								</span>
								<div>
									<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
										{group.eyebrow || (group.subcategory ? 'Subcategory' : 'Category')}
									</p>
									<h2
										id={`category-group-${group.id}`}
										class="text-surface-50! m-0 text-3xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
									>
										{group.label || group.subcategory?.name || 'General'}
									</h2>
								</div>
							</div>
							<span class="text-tertiary-500 text-sm font-black uppercase italic tabular-nums">
								{group.articles.length}
								{group.articles.length === 1 ? 'guide' : 'guides'}
							</span>
						</div>
					{/if}

					{#if group.articles.length > 0}
						{@const reorderableGroupArticles = group.articles.filter(
							(item) => !isStaticLearnCatalogFallbackId(item.id)
						)}
						<div class="grid gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
							{#each group.articles as article, articleIndex (article.id ?? article.slug)}
								{@const reorderIndex = reorderableGroupArticles.findIndex(
									(item) => item.id === article.id
								)}
								{@render articleCard(
									article,
									reorderIndex >= 0 ? reorderIndex : articleIndex,
									reorderIndex >= 0 ? reorderableGroupArticles.length : group.articles.length,
									articleIndex
								)}
							{/each}
						</div>
					{:else}
						<div class="border-surface-800 text-surface-300 border-2 p-6 text-sm font-medium">
							No articles in this section yet.
						</div>
					{/if}
				</section>
			{/each}
		{/if}

		{#if visibleGroups.length === 0}
			<div class="border-surface-50 flex flex-col items-start gap-5 border-t-2 pt-10">
				<span class="bg-primary-500 text-surface-950 flex h-14 w-14 items-center justify-center">
					<IconBookOpen class="h-7 w-7" aria-hidden="true" />
				</span>
				<h3 class="text-surface-50! m-0 text-2xl font-black uppercase italic sm:text-3xl">
					{#if hasSearchFilter && activeSubcategory !== 'all'}
						No matches in {activeSubcategoryLabel}{effectiveSearchQuery
							? ` for “${effectiveSearchQuery}”`
							: ''}
					{:else if hasSearchFilter}
						No matches in {data.category.name}{effectiveSearchQuery
							? ` for “${effectiveSearchQuery}”`
							: ''}
					{:else if activeSubcategory !== 'all'}
						No guides in {activeSubcategoryLabel}
					{:else}
						No articles found
					{/if}
				</h3>
				<p class="text-surface-300 m-0 max-w-xl text-base leading-relaxed">
					{#if hasSearchFilter && activeSubcategory !== 'all' && totalCategoryMatches > 0}
						{totalCategoryMatches} matching {totalCategoryMatches === 1 ? 'guide is' : 'guides are'} available
						{#if matchingSiblingGroupLabels.length > 0}
							in {matchingSiblingGroupLabels.join(', ')} under {data.category.name}.
						{:else}
							across {data.category.name}.
						{/if}
					{:else if hasSearchFilter && activeSubcategory !== 'all'}
						No matching guides were found in {activeSubcategoryLabel} or across {data.category
							.name}. Try clearing the subcategory filter or searching with broader terms.
					{:else if hasSearchFilter}
						No guides in {data.category.name} match{effectiveSearchQuery
							? ` “${effectiveSearchQuery}”`
							: ' your search'}. {#if totalArticles > 0}Clear your search to browse {totalArticles ===
							1
								? `the ${data.category.name} guide`
								: `all ${totalArticles} ${data.category.name} guides`}, or search all Learn guides.{:else}Clear
							your search or search all Learn guides.{/if}
					{:else if !hasSearchFilter && activeSubcategory !== 'all'}
						No guides are assigned to {activeSubcategoryLabel} yet. Clear the subcategory filter to browse
						all guides in {data.category.name}.
					{:else if data.canEdit}
						No guides have been published in {data.category.name} yet. Create the first guide for this
						category or browse all Learn guides.
					{:else}
						No guides have been published in {data.category.name} yet. Browse all Learn guides or sign
						in to create the first guide for this category.
					{/if}
				</p>
				<div class="flex flex-wrap items-center gap-3 pt-2">
					{#if hasSearchFilter && activeSubcategory !== 'all' && totalCategoryMatches > 0}
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 items-center gap-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11"
							onclick={() => selectSubcategory('all', { restoreFocus: true })}
						>
							<span>
								Show {totalCategoryMatches}
								{totalCategoryMatches === 1 ? 'match' : 'matches'} across all {data.category.name}
							</span>
							<IconArrowRight class="h-4 w-4 shrink-0" aria-hidden="true" />
						</button>
					{/if}
					{#if hasSearchFilter}
						<a
							href={fullLibrarySearchHref}
							class={activeSubcategory !== 'all' && totalCategoryMatches > 0
								? 'border-surface-50 bg-surface-950 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11'
								: 'bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 items-center gap-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11'}
						>
							<span>Search all Learn guides</span>
							<IconArrowRight class="h-4 w-4 shrink-0" aria-hidden="true" />
						</a>
					{/if}
					{#if activeSubcategory !== 'all'}
						<button
							type="button"
							class="border-surface-50 bg-surface-950 text-surface-50 hover:bg-surface-50 hover:text-surface-950 min-h-11 border-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11"
							onclick={() => selectSubcategory('all', { restoreFocus: true })}
						>
							Clear subcategory filter
						</button>
					{/if}
					{#if hasSearchFilter}
						<button
							type="button"
							class="border-surface-50 bg-surface-950 text-surface-50 hover:bg-surface-50 hover:text-surface-950 min-h-11 border-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11"
							onclick={clearCategorySearch}
						>
							Clear search
						</button>
					{/if}
					{#if !hasSearchFilter && activeSubcategory === 'all'}
						{#if data.canEdit}
							<a
								href={createCategoryArticleHref}
								class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 items-center gap-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11"
							>
								<IconPlus class="h-4 w-4 shrink-0" aria-hidden="true" />
								<span>Create article</span>
							</a>
						{:else}
							<button
								type="button"
								class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 items-center gap-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11"
								onclick={openCreateGuideSignIn}
							>
								<span>Sign in to create a guide</span>
								<IconArrowRight class="h-4 w-4 shrink-0" aria-hidden="true" />
							</button>
						{/if}
						<a
							href="/learn"
							class="border-surface-50 bg-surface-950 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-6 py-3.5 text-xs font-black tracking-[0.18em] uppercase transition pointer-coarse:min-h-11"
						>
							<span>Browse all Learn guides</span>
						</a>
					{/if}
				</div>
			</div>
		{/if}
	</div>
</div>

<!-- ── Hidden forms for server actions ── -->
<form
	id="reorder-subcategories-form"
	method="POST"
	action="?/updateOrder"
	use:enhance
	class="hidden"
>
	<input type="hidden" name="type" value="subcategory" />
	<input type="hidden" name="searchActive" value={hasSearchFilter ? 'true' : 'false'} />
	<input type="hidden" name="items" id="reorder-subcategories-payload" />
</form>

<form id="reorder-articles-form" method="POST" action="?/updateOrder" use:enhance class="hidden">
	<input type="hidden" name="type" value="article" />
	<input type="hidden" name="searchActive" value={hasSearchFilter ? 'true' : 'false'} />
	<input type="hidden" name="items" id="reorder-articles-payload" />
</form>

<form
	id="delete-subcategory-form"
	method="POST"
	action="?/deleteSubcategory"
	use:enhance={() => {
		deletingSubcategory = true;
		deleteSubcategoryError = '';
		const resolvePending = resolveDeleteSubmit;
		resolveDeleteSubmit = null;
		return async ({ result, update }) => {
			try {
				deletingSubcategory = false;
				if (result.type === 'failure') {
					deleteDialogOpen = false;
					pendingDeleteSubcategory = null;
					deleteSubcategoryError =
						String(result.data?.error || '').trim() || 'Unable to delete subcategory.';
					await update({ reset: false });
					if (!deleteTriggerEl || !deleteTriggerEl.isConnected) {
						deleteTriggerEl = resolvePostDeleteFocusTarget();
					}
					return;
				}
				if (result.type === 'error') {
					deleteDialogOpen = false;
					pendingDeleteSubcategory = null;
					deleteSubcategoryError = 'Unable to delete subcategory right now.';
					if (!deleteTriggerEl || !deleteTriggerEl.isConnected) {
						deleteTriggerEl = resolvePostDeleteFocusTarget();
					}
					return;
				}
				exitReorderMode();
				await update();
				await tick();
				deleteTriggerEl = resolvePostDeleteFocusTarget();
				// ConfirmDialog restores focus without scrolling, so bring the target into view here.
				deleteTriggerEl?.scrollIntoView({ block: 'nearest' });
			} finally {
				resolvePending?.();
			}
		};
	}}
	class="hidden"
>
	<input type="hidden" name="slug" id="delete-subcategory-slug" />
</form>

<ConfirmDialog
	bind:open={deleteDialogOpen}
	title={pendingDeleteSubcategory
		? `Delete “${pendingDeleteSubcategory.name}”?`
		: 'Delete subcategory?'}
	description={pendingDeleteSubcategory
		? `Remove the empty subcategory “${pendingDeleteSubcategory.name}” from ${data.category.name}.`
		: 'Remove this empty subcategory from the category.'}
	details={pendingDeleteSubcategory
		? [{ label: 'Subcategory', value: pendingDeleteSubcategory.name }]
		: []}
	warning="This permanently deletes the subcategory and cannot be undone."
	confirmLabel="Delete subcategory"
	busyLabel="Deleting…"
	cancelLabel="Cancel"
	tone="danger"
	busy={deletingSubcategory}
	returnFocusEl={deleteTriggerEl}
	onConfirm={confirmDeleteSubcategory}
	onCancel={clearPendingDeleteSubcategory}
/>
