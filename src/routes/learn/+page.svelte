<script>
	import { onDestroy, onMount, untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { browser } from '$app/env';
	import { afterNavigate, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import { buildLearnCardExcerpt, resolveLearnCardHref } from '#lib/learn/readingAid';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { applyLearnUrlState, parseLearnUrlState } from '#lib/url/directoryUrlState';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconBookOpen from '@lucide/svelte/icons/book-open';
	import IconClock3 from '@lucide/svelte/icons/clock-3';
	import IconLayersThree from '@lucide/svelte/icons/layers';
	import IconSearch from '@lucide/svelte/icons/search';

	const { data } = $props();
	const assistantContext = getAssistantContext();
	const report = $derived(data.featuredReport);

	$effect(() => {
		return assistantContext.register(() => ({
			mode: 'learn-library'
		}));
	});

	const pageSize = 12;
	/** @type {SvelteSet<string>} */
	const failedCardCoverUrls = new SvelteSet();
	const mapGuide = {
		slug: 'bike-map-errors',
		title: 'How to spot and report bike map errors',
		category_name: 'Education',
		category_slug: 'education',
		updated_at: '2026-12-20T12:00:00Z',
		summary:
			'Check missing bike lanes, paths and wrong directions. Compare the map with the street, find who can fix it and copy a report.'
	};
	const articles = $derived([mapGuide, ...(data?.articles ?? [])]);
	const categories = $derived(
		Array.from(new Set(articles.map((article) => article.category_name).filter(Boolean))).sort()
	);
	const categoryPairs = $derived.by(() => {
		const map = new Map();
		for (const article of articles) {
			if (article.category_name && article.category_slug && !map.has(article.category_name)) {
				map.set(article.category_name, article.category_slug);
			}
		}
		return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
	});

	/**
	 * @param {import('#lib/url/directoryUrlState').SearchParamsInput} searchParamsInput
	 */
	function readUrlState(searchParamsInput) {
		const currentArticles = articles;
		/** @type {string[]} */
		const currentCategories = Array.from(
			new Set(currentArticles.map((article) => article.category_name).filter(Boolean))
		).sort();
		/** @type {Map<string, string>} */
		const pairsMap = new Map();
		for (const article of currentArticles) {
			if (article.category_name && article.category_slug && !pairsMap.has(article.category_name)) {
				pairsMap.set(article.category_name, article.category_slug);
			}
		}
		return parseLearnUrlState(searchParamsInput, {
			pageSize,
			categoryPairs: Array.from(pairsMap.entries()),
			categories: currentCategories
		});
	}

	const initialSearchQuery = untrack(() => page.url.search);
	const initialUrlState = untrack(() => readUrlState(page.url.searchParams));
	let search = $state(untrack(() => initialUrlState.search || data?.initialQuery || ''));
	let category = $state(initialUrlState.category);
	let visibleCount = $state(initialUrlState.visibleCount);
	let activeQuery = $state(untrack(() => data?.initialQuery ?? ''));
	let serverResults = $state(untrack(() => data?.initialSearchResults ?? null));
	let searching = $state(false);
	let searchError = $state('');
	let routerReady = false;
	let debounceTimer = null;
	let activeController = null;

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

	function syncUrlToState(
		nextSearch = search,
		nextCategory = category,
		nextVisibleCount = visibleCount
	) {
		if (!browser || !routerReady) return;
		const currentUrl = new URL(window.location.href);
		const nextUrl = applyLearnUrlState(currentUrl, {
			search: nextSearch,
			category: nextCategory,
			visibleCount: nextVisibleCount,
			pageSize
		});
		if (nextUrl.href !== currentUrl.href) {
			replaceState(nextUrl, { ...page.state });
		}
	}

	async function runServerSearch(trimmedQuery, { syncUrl = true } = {}) {
		if (syncUrl) {
			syncUrlToState(trimmedQuery, category, visibleCount);
		}
		const controller = new AbortController();
		activeController = controller;
		searching = true;
		searchError = '';

		try {
			const params = new URLSearchParams({ q: trimmedQuery });
			const response = await fetch(`/api/learn/search?${params.toString()}`, {
				signal: controller.signal
			});
			const payload = await response.json().catch(() => ({}));
			if (activeController !== controller) return;
			if (!response.ok) {
				throw new Error(payload?.error || 'Unable to search the Learn library right now.');
			}
			serverResults = Array.isArray(payload?.articles) ? payload.articles : [];
			activeQuery = payload?.query ?? trimmedQuery;
		} catch (err) {
			if (err?.name === 'AbortError') return;
			if (activeController === controller) {
				searchError = err?.message || 'Unable to search the Learn library right now.';
			}
		} finally {
			if (activeController === controller) {
				searching = false;
				activeController = null;
			}
		}
	}

	function restoreStateFromUrl(searchParamsInput) {
		const restored = readUrlState(searchParamsInput);
		search = restored.search;
		category = restored.category;
		visibleCount = restored.visibleCount;

		const trimmed = restored.search.trim();
		if (!trimmed) {
			clearPendingSearch();
			searching = false;
			searchError = '';
			activeQuery = '';
			serverResults = null;
			return;
		}

		if (data?.initialQuery === trimmed && data?.initialSearchResults) {
			clearPendingSearch();
			searching = false;
			searchError = '';
			activeQuery = data.initialQuery;
			serverResults = data.initialSearchResults;
			return;
		}

		if (activeQuery === trimmed && serverResults !== null) {
			return;
		}

		clearPendingSearch();
		void runServerSearch(trimmed, { syncUrl: false });
	}

	function handleSearchChange(nextValue) {
		search = nextValue;
		visibleCount = pageSize;
		clearPendingSearch();

		const trimmed = nextValue.trim();
		if (!trimmed) {
			searching = false;
			searchError = '';
			activeQuery = '';
			serverResults = null;
			syncUrlToState('', category, pageSize);
			return;
		}

		searching = true;
		searchError = '';
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			void runServerSearch(trimmed);
		}, 250);
	}

	function handleCategoryChange(nextCategory) {
		category = nextCategory;
		visibleCount = pageSize;
		syncUrlToState(search, nextCategory, pageSize);
	}

	function clearLearnFilters() {
		clearPendingSearch();
		search = '';
		category = 'all';
		visibleCount = pageSize;
		searching = false;
		searchError = '';
		activeQuery = '';
		serverResults = null;
		syncUrlToState('', 'all', pageSize);
	}

	function showMoreArticles() {
		visibleCount += pageSize;
		syncUrlToState(search, category, visibleCount);
	}

	afterNavigate(({ type }) => {
		routerReady = true;
		if (type === 'popstate' || type === 'link') {
			restoreStateFromUrl(new URL(window.location.href).searchParams);
		} else if (type === 'enter' && window.location.search !== initialSearchQuery) {
			restoreStateFromUrl(new URL(window.location.href).searchParams);
		}
	});

	onMount(() => {
		routerReady = true;
		if (window.location.search !== initialSearchQuery) {
			restoreStateFromUrl(new URL(window.location.href).searchParams);
		} else {
			syncUrlToState();
		}
		const handlePopState = () => {
			restoreStateFromUrl(new URL(window.location.href).searchParams);
		};
		window.addEventListener('popstate', handlePopState);
		return () => {
			window.removeEventListener('popstate', handlePopState);
		};
	});

	const hasActiveSearch = $derived(Boolean(search.trim()));
	const activeCategoryPair = $derived(
		category === 'all'
			? null
			: (categoryPairs.find(([catName]) => catName.toLowerCase() === category.toLowerCase()) ??
					null)
	);
	const filteredArticles = $derived.by(() => {
		const matchesGuide = search
			.trim()
			.toLowerCase()
			.split(/\s+/)
			.every((word) =>
				(
					mapGuide.title +
					' ' +
					mapGuide.summary +
					' cycling infrastructure OpenStreetMap Google Maps Philadelphia'
				)
					.toLowerCase()
					.includes(word)
			);
		const source =
			hasActiveSearch && serverResults !== null
				? matchesGuide
					? [mapGuide, ...serverResults]
					: serverResults
				: articles;
		return source.filter(
			(article) =>
				category === 'all' || (article.category_name ?? '').toLowerCase() === category.toLowerCase()
		);
	});
	const statusAnnouncement = $derived.by(() => {
		if (searching) return 'Searching guides…';
		if (searchError) return searchError;
		const count = filteredArticles.length;
		const noun = count === 1 ? 'article' : 'articles';
		if (hasActiveSearch && activeQuery) {
			return `${count} matching ${noun} for “${activeQuery}”`;
		}
		return `${count} ${noun}`;
	});

	function formatDate(value) {
		if (!value) return 'Recently updated';
		return new Date(value).toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		});
	}
</script>

<svelte:head>
	<title>Learn · 3 Feet Please</title>
	<meta
		name="description"
		content="Collaborative wiki guides for bike safety, advocacy, and community organizing."
	/>
</svelte:head>

<div class="flex min-w-0 flex-col">
	<!-- HERO -->
	<header class="bg-surface-950 text-surface-50 border-surface-800 @container border-b-2">
		<div class="grid grid-cols-1 @[52rem]:grid-cols-[minmax(0,1.35fr)_minmax(0,0.65fr)]">
			<div
				class="border-primary-500 flex min-w-0 flex-col justify-between gap-6 border-l-4 px-6 py-8 sm:px-10 lg:px-12 lg:py-10"
			>
				<div class="flex min-w-0 flex-col gap-3">
					<p
						class="text-primary-500 m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold tracking-[0.22em] uppercase"
					>
						<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
						<IconBookOpen class="h-4 w-4 shrink-0" />
						<span>The shared field guide</span>
					</p>

					<h1
						class="text-surface-50! m-0 min-w-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] text-balance wrap-anywhere uppercase italic sm:text-5xl"
					>
						A little knowledge. <span class="text-primary-500">A better ride.</span>
					</h1>
					<p class="text-surface-300 m-0 max-w-xl text-base leading-snug font-medium text-balance">
						Practical guides for safer cycling and stronger communities. Find an answer, learn
						something new, or share what you know.
					</p>
				</div>

				<div
					class="border-surface-800 flex flex-wrap items-center justify-between gap-4 border-t pt-5"
				>
					<div class="flex flex-wrap gap-3">
						<a
							href="#library"
							class="bg-surface-800 text-surface-50 hover:bg-primary-500 hover:text-surface-950 inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
							>Browse {articles.length} guides <IconArrowRight class="h-4 w-4 shrink-0" /></a
						>
						<a
							href="/learn/safe-passing-laws"
							class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex items-center justify-center gap-2 border-2 px-5 py-2.5 text-sm font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
							>50-state passing laws <IconArrowUpRight class="h-4 w-4 shrink-0" /></a
						>
					</div>
				</div>
			</div>

			<div
				class="bg-surface-900 text-surface-50 border-surface-800 border-t-tertiary-500 relative flex min-w-0 flex-col justify-between gap-6 border-t-4 px-6 py-7 sm:px-10 lg:px-10 lg:py-8 @[52rem]:border-l-2"
			>
				<div class="border-surface-800 grid grid-cols-1 border-2 @[18rem]:grid-cols-2">
					<div class="border-surface-800 flex min-w-0 flex-col justify-between gap-3 p-4">
						<span
							class="text-tertiary-500 flex flex-wrap items-center gap-2 text-xs font-black tracking-[0.2em] wrap-anywhere uppercase"
						>
							<IconBookOpen class="h-4 w-4 shrink-0" />
							<span>Guides</span>
						</span>
						<span
							class="text-primary-500 text-4xl leading-none font-black tracking-tighter italic tabular-nums sm:text-5xl"
						>
							{String(articles.length).padStart(2, '0')}
						</span>
					</div>
					<div
						class="border-surface-800 flex min-w-0 flex-col justify-between gap-3 border-t-2 p-4 @[18rem]:border-t-0 @[18rem]:border-l-2"
					>
						<span
							class="text-tertiary-500 flex flex-wrap items-center gap-2 text-xs font-black tracking-[0.2em] wrap-anywhere uppercase"
						>
							<IconLayersThree class="h-4 w-4 shrink-0" />
							<span>Topics</span>
						</span>
						<span
							class="text-surface-50 text-4xl leading-none font-black tracking-tighter italic tabular-nums sm:text-5xl"
						>
							{String(categoryPairs.length).padStart(2, '0')}
						</span>
					</div>
				</div>
			</div>
		</div>
	</header>

	<!-- FEATURED RESEARCH -->
	<section
		class="bg-primary-500 text-surface-950 border-surface-950 @container border-b-4 px-6 py-10 sm:px-10 lg:px-12 lg:py-12"
		aria-labelledby="featured-report-heading"
	>
		<div
			class="grid grid-cols-1 items-center gap-8 @[52rem]:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]"
		>
			<div class="flex min-w-0 flex-col gap-5">
				<p
					class="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-black tracking-[0.22em] uppercase"
				>
					<span class="bg-surface-950 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
					<span>Featured research · Free toolkit</span>
				</p>
				<h2
					id="featured-report-heading"
					class="text-surface-950! m-0 min-w-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] text-balance wrap-anywhere uppercase italic sm:text-6xl"
				>
					Safer cycling.<br />Better messages.
				</h2>
				<p class="m-0 max-w-xl text-base leading-snug font-semibold sm:text-lg">
					What actually makes a road-safety message work? We reviewed {report.sourceCount} studies and
					guidance documents, then turned them into seven decisions, a campaign planner, and free templates
					your group can customize in Canva.
				</p>
				<ul
					class="m-0 grid max-w-lg min-w-0 list-none grid-cols-1 gap-3 p-0 @[18rem]:grid-cols-3"
					aria-label="In the toolkit"
				>
					{#each [[report.sourceCount, 'sources reviewed'], [report.stepCount, 'key decisions'], [report.templateCount, 'free templates']] as [n, label] (label)}
						<li class="border-surface-950 min-w-0 border-t-4 pt-2">
							<span class="block text-3xl leading-none font-black italic tabular-nums sm:text-4xl"
								>{n}</span
							>
							<span class="block text-xs font-bold wrap-anywhere uppercase">{label}</span>
						</li>
					{/each}
				</ul>
				<div class="flex flex-wrap gap-3">
					<a
						href="/learn/safer-cycling-better-messages"
						class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex items-center gap-2 px-5 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>Explore the report <IconArrowRight class="h-4 w-4 shrink-0" /></a
					>
					<a
						href="/learn/safer-cycling-better-messages?mode=campaign#campaign-gallery"
						class="border-surface-950 text-surface-950 hover:bg-surface-950 hover:text-primary-500 inline-flex items-center gap-2 border-2 px-5 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline pointer-coarse:min-h-11"
						>Get the templates</a
					>
					<a
						href={report.quickPdfUrl}
						target="_blank"
						rel="noopener"
						class="text-surface-950 inline-flex items-center gap-1 px-2 py-3 text-sm font-bold underline pointer-coarse:min-h-11"
						>One-page guide (PDF) <IconArrowUpRight class="h-4 w-4 shrink-0" /></a
					>
				</div>
			</div>
			<div class="min-w-0 overflow-hidden px-3 py-2">
				<a
					href="/learn/safer-cycling-better-messages?mode=campaign#campaign-gallery"
					class="relative mx-auto block h-72 w-full max-w-md sm:h-96"
					aria-label="See the campaign templates"
				>
					{#each report.posters as poster, i (poster.id)}
						<img
							src={poster.src}
							alt={poster.alt}
							loading="lazy"
							decoding="async"
							class={`border-surface-50 absolute aspect-[8.5/11] w-[46%] border-4 object-cover shadow-2xl transition hover:z-10 hover:rotate-0 ${
								i === 0
									? 'top-6 left-0 z-[2] -rotate-6'
									: i === 1
										? 'top-0 right-0 z-[1] rotate-6'
										: 'right-[22%] bottom-0 z-[3] w-[40%] rotate-2'
							}`}
						/>
					{/each}
				</a>
			</div>
		</div>
	</section>

	<!-- STICKY SEARCH BAR -->
	<div
		id="library"
		class="bg-surface-900 text-surface-50 border-surface-800 sticky top-[var(--app-header-height)] z-10 scroll-mt-[var(--app-header-height)] border-b-2 px-4 py-3 sm:px-10 lg:px-12"
	>
		<div class="flex min-w-0 flex-col gap-2">
			<div class="flex flex-wrap items-center gap-2">
				<label class="relative block min-w-0 flex-1">
					<span
						class="text-surface-400 pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
					>
						<IconSearch class="h-4 w-4" />
					</span>
					<input
						value={search}
						oninput={(event) => handleSearchChange(event.currentTarget.value)}
						class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 h-11 w-full border-2 pr-4 pl-10 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
						type="search"
						aria-label="Search articles"
						placeholder="Search the field guide…"
					/>
				</label>
				{#if search || category !== 'all'}
					<button
						type="button"
						class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 h-11 shrink-0 px-4 text-xs font-black tracking-wide uppercase transition"
						onclick={clearLearnFilters}
					>
						Reset
					</button>
				{/if}
			</div>

			{#if searchError}
				<p class="bg-tertiary-500 text-surface-950 m-0 px-4 py-2 text-xs font-bold" role="alert">
					{searchError}
				</p>
			{/if}
		</div>
	</div>

	<!-- TOPIC FILTERS -->
	<div
		class="bg-surface-900 text-surface-50 border-surface-800 border-b-2 px-4 py-3.5 sm:px-10 sm:py-4 lg:px-12"
	>
		<div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Topic filters">
			<button
				type="button"
				aria-pressed={category === 'all'}
				class="min-h-9 border-2 px-3 py-1.5 text-xs font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 {category ===
				'all'
					? 'bg-primary-500 border-primary-500 text-surface-950'
					: 'bg-surface-950 border-surface-700 text-surface-50 hover:border-primary-500 hover:text-primary-500'}"
				onclick={() => handleCategoryChange('all')}
			>
				All topics
			</button>

			{#each categoryPairs as [catName, catSlug] (catSlug)}
				{@const isSelected = category.toLowerCase() === catName.toLowerCase()}
				<button
					type="button"
					aria-pressed={isSelected}
					class="min-h-9 min-w-0 border-2 px-3 py-1.5 text-left text-xs font-black tracking-[0.16em] wrap-anywhere uppercase transition pointer-coarse:min-h-11 {isSelected
						? 'bg-primary-500 border-primary-500 text-surface-950'
						: 'bg-surface-950 border-surface-700 text-surface-50 hover:border-primary-500 hover:text-primary-500'}"
					onclick={() => handleCategoryChange(isSelected ? 'all' : catName)}
				>
					{catName}
				</button>
			{/each}
		</div>
	</div>

	<!-- ARTICLES DIRECTORY -->
	<section
		class="bg-surface-950 @container px-6 py-10 sm:px-10 lg:px-12 lg:py-12"
		aria-labelledby="library-heading"
	>
		<div class="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
			<div class="flex min-w-0 flex-col gap-2">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					The library
				</p>
				<h2
					id="library-heading"
					class="text-surface-50! m-0 min-w-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] wrap-anywhere uppercase italic sm:text-4xl"
				>
					Find your next read
				</h2>
			</div>
			<div class="flex flex-wrap items-center gap-3 sm:justify-end">
				{#if activeCategoryPair}
					<a
						href={`/learn/category/${activeCategoryPair[1]}`}
						class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-9 min-w-0 items-center gap-1.5 border-2 px-3.5 py-1.5 text-xs font-black tracking-[0.16em] wrap-anywhere uppercase transition hover:no-underline pointer-coarse:min-h-11"
					>
						<span>Open {activeCategoryPair[0]} collection</span>
						<IconArrowUpRight class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
					</a>
				{/if}
				<p
					class="text-tertiary-500 m-0 text-sm font-black tracking-wide uppercase italic tabular-nums"
					role="status"
					aria-live="polite"
					aria-busy={searching}
				>
					{statusAnnouncement}
				</p>
			</div>
		</div>

		<!-- Lane divider -->
		<div
			class="my-6 h-1 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_48px,transparent_48px_80px)]"
			aria-hidden="true"
		></div>

		{#if filteredArticles.length}
			<div
				class="border-surface-800 grid grid-cols-1 border-t-2 border-l-2 @[38rem]:grid-cols-2 @[60rem]:grid-cols-3"
			>
				{#each filteredArticles.slice(0, visibleCount) as article, index (article.id ?? article.slug)}
					{@const showCardCover =
						Boolean(article.cover_image_url) && !failedCardCoverUrls.has(article.cover_image_url)}
					<a
						class="group bg-surface-950 text-surface-50 border-surface-800 hover:bg-surface-900 flex h-full min-w-0 flex-col justify-between border-r-2 border-b-2 transition hover:no-underline"
						href={resolveLearnCardHref(article, hasActiveSearch && serverResults !== null)}
					>
						{#if showCardCover}
							<div
								class="border-surface-800 relative aspect-[16/9] w-full overflow-hidden border-b-2"
							>
								<img
									class="h-full w-full object-cover"
									src={optimizedImageUrl(article.cover_image_url, {
										width: 768,
										height: 432,
										quality: 64
									})}
									alt={article.title}
									loading="lazy"
									width="768"
									height="432"
									decoding="async"
									use:watchImageError={() => failedCardCoverUrls.add(article.cover_image_url)}
								/>
								<span
									class="bg-primary-500 text-surface-950 absolute top-0 left-0 px-3 py-1.5 text-xs font-black tracking-[0.2em] uppercase"
								>
									{article.category_name}
								</span>
							</div>
						{/if}
						<div class="flex min-w-0 flex-1 flex-col justify-between gap-5 p-6">
							<div class="flex min-w-0 flex-col gap-3">
								<div class="flex flex-wrap items-baseline justify-between gap-3">
									<span
										class="text-tertiary-500 group-hover:text-primary-500 text-2xl leading-none font-black italic tabular-nums"
									>
										{String(index + 1).padStart(2, '0')}
									</span>
									{#if !showCardCover}
										<span
											class="bg-secondary-500 text-surface-50 px-2.5 py-1 text-xs font-black tracking-[0.18em] wrap-anywhere uppercase"
										>
											{article.category_name}
										</span>
									{/if}
								</div>
								<h3
									class="text-surface-50! group-hover:text-primary-500! m-0 min-w-0 text-xl leading-tight font-black wrap-anywhere uppercase sm:text-2xl"
								>
									{article.title}
								</h3>
								{#if hasActiveSearch && serverResults !== null && article.matched_snippet}
									{#if article.matched_heading && article.matched_heading.toLowerCase() !== 'overview'}
										<p class="text-tertiary-500 m-0 text-xs font-bold tracking-[0.18em] uppercase">
											Section · {article.matched_heading}
										</p>
									{/if}
									<p class="text-surface-300 m-0 line-clamp-3 text-sm leading-relaxed">
										{article.matched_snippet}
									</p>
								{:else}
									<p class="text-surface-300 m-0 line-clamp-3 text-sm leading-relaxed">
										{buildLearnCardExcerpt(article)}
									</p>
								{/if}
							</div>
							<div
								class="border-surface-800 flex flex-wrap items-center justify-between gap-3 border-t pt-4 text-xs font-bold tracking-wider uppercase"
							>
								<span class="text-surface-400 flex items-center gap-2">
									<IconClock3 class="h-4 w-4 shrink-0" />
									{formatDate(article.updated_at)}
								</span>
								<span class="text-primary-500 flex items-center gap-1.5 font-black">
									Read
									<IconArrowRight class="h-4 w-4 shrink-0 transition group-hover:translate-x-1" />
								</span>
							</div>
						</div>
					</a>
				{/each}
			</div>
			{#if visibleCount < filteredArticles.length}
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 mt-6 min-h-11 px-6 py-3 text-xs font-black tracking-[0.18em] uppercase transition"
					onclick={showMoreArticles}>Show more articles</button
				>
			{/if}
		{:else}
			<div class="border-surface-50 flex flex-col items-start gap-4 border-t-2 pt-8">
				<p class="text-surface-50 m-0 text-2xl font-black uppercase italic">
					No articles match that filter.
				</p>
				<p class="text-surface-300 m-0 text-base">Try a broader search or explore all topics.</p>
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 px-7 py-4 text-sm font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
					onclick={clearLearnFilters}
				>
					Clear filters
				</button>
			</div>
		{/if}
	</section>
</div>
