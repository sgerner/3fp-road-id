<script>
	import { onMount, tick, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import { buildShallowReplaceGotoOptions } from '#lib/client/navigationCore.js';
	import {
		THREE_FEET_LAWS,
		THREE_FEET_LAWS_LAST_REVIEWED,
		THREE_FEET_LAWS_SOURCE_FILE,
		THREE_FEET_LAW_STATUS_LABELS,
		applyLawDirectoryUrlState,
		filterAndRankThreeFeetLaws,
		parseLawDirectoryUrlState,
		resolveLawJurisdiction
	} from '#lib/microsites/laws.js';
	import { buildAbsoluteUrl, buildCanonicalUrl } from '#lib/seo.js';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconRotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconShieldCheck from '@lucide/svelte/icons/shield-check';
	import IconX from '@lucide/svelte/icons/x';

	let { data } = $props();
	const assistantContext = getAssistantContext();

	$effect(() => {
		return assistantContext.register(() => ({
			mode: 'learn-article',
			articleSlug: data?.article?.slug || 'safe-passing-laws',
			articleTitle: data?.article?.title || 'State Safe-Passing Laws'
		}));
	});

	const initialUrlState = untrack(() =>
		parseLawDirectoryUrlState(page.url?.searchParams, page.url?.hash || '', THREE_FEET_LAWS)
	);

	/**
	 * @param {{ query?: string, filter?: string, expandedSlug?: string }} state
	 */
	function computeDefaultOpenSlugs({ query = '', filter = 'all', expandedSlug = '' } = {}) {
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query, filter });
		if (matches.length === 1) return [matches[0].slug];
		if (expandedSlug && matches.some((law) => law.slug === expandedSlug)) return [expandedSlug];
		if (!String(query ?? '').trim() && matches[0]) return [matches[0].slug];
		return [];
	}

	let lawQuery = $state(initialUrlState.query);
	let lawFilter = $state(initialUrlState.filter);
	let expandedSlug = $state(initialUrlState.expandedSlug);
	/** @type {string[]} */
	let openSlugs = $state(computeDefaultOpenSlugs(initialUrlState));

	const filteredLaws = $derived.by(() =>
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: lawQuery,
			filter: lawFilter
		})
	);

	const lawCounts = $derived.by(() => ({
		all: THREE_FEET_LAWS.length,
		rule: THREE_FEET_LAWS.filter((law) => law.status !== 'no-specific-law').length,
		'no-specific-law': THREE_FEET_LAWS.filter((law) => law.status === 'no-specific-law').length,
		fourFootPlus: THREE_FEET_LAWS.filter((law) => law.status === 'higher-standard').length
	}));

	const visitorLaw = $derived(
		data?.visitorStateCode ? resolveLawJurisdiction(data.visitorStateCode, THREE_FEET_LAWS) : null
	);

	const hasActiveFilters = $derived(Boolean(lawQuery.trim()) || lawFilter !== 'all');

	const activeExpandedSlug = $derived.by(() => {
		if (filteredLaws.length === 1) {
			return filteredLaws[0].slug;
		}
		if (expandedSlug && filteredLaws.some((law) => law.slug === expandedSlug)) {
			return expandedSlug;
		}
		return '';
	});

	const canonicalUrl = $derived(
		buildCanonicalUrl(page.url, ['state', 'q', 'filter', 'auth', 'returnTo'])
	);

	const structuredData = $derived.by(() => {
		const origin = data?.siteOrigin || page.url.origin;
		const pageUrl = buildAbsoluteUrl(origin, '/learn/safe-passing-laws');
		return {
			'@context': 'https://schema.org',
			'@graph': [
				{
					'@type': 'BreadcrumbList',
					itemListElement: [
						{
							'@type': 'ListItem',
							position: 1,
							name: 'Home',
							item: buildAbsoluteUrl(origin, '/')
						},
						{
							'@type': 'ListItem',
							position: 2,
							name: 'Learn',
							item: buildAbsoluteUrl(origin, '/learn')
						},
						{
							'@type': 'ListItem',
							position: 3,
							name: 'State Safe-Passing Laws',
							item: pageUrl
						}
					]
				},
				{
					'@type': 'CollectionPage',
					name: 'US State Bicycle Safe-Passing Laws Directory',
					description:
						'State-by-state bicycle safe-passing distances, plain-language summaries, postal-code lookup, and verified statutory citations across all 50 US states and D.C.',
					url: pageUrl,
					isPartOf: {
						'@type': 'WebSite',
						name: '3 Feet Please',
						url: buildAbsoluteUrl(origin, '/')
					}
				}
			]
		};
	});

	/**
	 * @param {string} status
	 */
	function lawStatusLabel(status) {
		return THREE_FEET_LAW_STATUS_LABELS[status] || 'Reference entry';
	}

	/**
	 * @param {string} status
	 */
	function statusBadgeClasses(status) {
		if (status === 'no-specific-law') {
			return 'border-tertiary-500/80 text-tertiary-400 bg-surface-950';
		}
		if (status === 'higher-standard') {
			return 'border-primary-500/80 text-primary-400 bg-surface-950';
		}
		return 'border-surface-700 text-surface-200 bg-surface-950';
	}

	/**
	 * @param {Record<string, any>} law
	 */
	function isLawOpen(law) {
		if (filteredLaws.length === 1) return true;
		return openSlugs.includes(law.slug);
	}

	function syncUrlState({ query = lawQuery, filter = lawFilter, slug = activeExpandedSlug } = {}) {
		if (typeof window === 'undefined') return;
		const nextUrl = applyLawDirectoryUrlState(
			window.location.href,
			{
				query,
				filter,
				expandedSlug: slug
			},
			THREE_FEET_LAWS
		);
		if (nextUrl.href === window.location.href) return;
		Promise.resolve(goto(nextUrl, buildShallowReplaceGotoOptions({}))).catch(() => {});
		if (window.location.href !== nextUrl.href && window.history?.replaceState) {
			window.history.replaceState(window.history.state, '', nextUrl.toString());
		}
	}

	/**
	 * @param {string} slug
	 * @param {{ focusSummary?: boolean }} [options]
	 */
	async function scrollJurisdictionIntoView(slug, { focusSummary = false } = {}) {
		if (!slug || typeof document === 'undefined') return;
		await tick();
		const target = document.getElementById(slug);
		if (!target) return;
		target.scrollIntoView({ block: 'start', behavior: 'auto' });
		if (focusSummary) {
			const summaryEl = target.querySelector('summary');
			if (summaryEl instanceof HTMLElement) {
				summaryEl.focus({ preventScroll: true });
			}
		}
	}

	/**
	 * @param {string} nextQuery
	 */
	function updateLawQuery(nextQuery) {
		lawQuery = nextQuery;
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: nextQuery,
			filter: lawFilter
		});
		const nextSlug = matches.length === 1 ? matches[0].slug : '';
		expandedSlug = nextSlug;
		openSlugs = computeDefaultOpenSlugs({
			query: nextQuery,
			filter: lawFilter,
			expandedSlug: nextSlug
		});
		syncUrlState({ query: nextQuery, filter: lawFilter, slug: nextSlug });
	}

	/**
	 * @param {Event & { currentTarget: HTMLInputElement }} event
	 */
	function handleQueryInput(event) {
		updateLawQuery(event.currentTarget.value);
	}

	function clearLawQuery() {
		updateLawQuery('');
	}

	/**
	 * @param {'all' | 'rule' | 'no-specific-law'} nextFilter
	 */
	function selectFilter(nextFilter) {
		lawFilter = nextFilter;
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: lawQuery,
			filter: nextFilter
		});
		const nextSlug =
			matches.length === 1
				? matches[0].slug
				: matches.some((item) => item.slug === expandedSlug)
					? expandedSlug
					: '';
		expandedSlug = nextSlug;
		openSlugs = computeDefaultOpenSlugs({
			query: lawQuery,
			filter: nextFilter,
			expandedSlug: nextSlug
		});
		syncUrlState({ query: lawQuery, filter: nextFilter, slug: nextSlug });
	}

	function resetDirectoryFilters() {
		lawQuery = '';
		lawFilter = 'all';
		expandedSlug = '';
		openSlugs = computeDefaultOpenSlugs({ query: '', filter: 'all', expandedSlug: '' });
		syncUrlState({ query: '', filter: 'all', slug: '' });
	}

	/**
	 * @param {Record<string, any>} law
	 * @param {Event & { currentTarget: HTMLDetailsElement }} event
	 */
	function handleDetailsToggle(law, event) {
		if (filteredLaws.length === 1) return;
		if (event.currentTarget.open) {
			if (!openSlugs.includes(law.slug)) {
				openSlugs = [...openSlugs, law.slug];
				expandedSlug = law.slug;
				syncUrlState({ query: lawQuery, filter: lawFilter, slug: law.slug });
			}
		} else if (openSlugs.includes(law.slug)) {
			openSlugs = openSlugs.filter((slug) => slug !== law.slug);
			if (expandedSlug === law.slug) {
				expandedSlug = '';
				syncUrlState({ query: lawQuery, filter: lawFilter, slug: '' });
			}
		}
	}

	/**
	 * Jumps to a jurisdiction while keeping all 51 jurisdictions browsable.
	 *
	 * @param {Record<string, any>} law
	 * @param {MouseEvent} [event]
	 */
	async function jumpToJurisdiction(law, event) {
		event?.preventDefault();
		lawQuery = '';
		lawFilter = 'all';
		expandedSlug = law.slug;
		openSlugs = [law.slug];
		syncUrlState({ query: '', filter: 'all', slug: law.slug });
		await scrollJurisdictionIntoView(law.slug, { focusSummary: true });
	}

	/**
	 * Focuses and isolates a single jurisdiction with a shareable `?state=XX#slug` URL.
	 *
	 * @param {Record<string, any>} law
	 * @param {MouseEvent} [event]
	 */
	async function isolateJurisdiction(law, event) {
		event?.preventDefault();
		lawQuery = law.stateCode;
		lawFilter = 'all';
		expandedSlug = law.slug;
		openSlugs = [law.slug];
		syncUrlState({ query: law.stateCode, filter: 'all', slug: law.slug });
		await scrollJurisdictionIntoView(law.slug, { focusSummary: true });
	}

	async function applyLocationFromBrowser() {
		if (typeof window === 'undefined') return;
		const parsed = parseLawDirectoryUrlState(
			window.location.search,
			window.location.hash,
			THREE_FEET_LAWS
		);
		lawQuery = parsed.query;
		lawFilter = parsed.filter;
		expandedSlug = parsed.expandedSlug;
		openSlugs = computeDefaultOpenSlugs(parsed);
		if (parsed.scrollTargetSlug) {
			await scrollJurisdictionIntoView(parsed.scrollTargetSlug);
		}
	}

	onMount(() => {
		applyLocationFromBrowser();

		const onHashOrPopState = () => {
			applyLocationFromBrowser();
		};
		window.addEventListener('hashchange', onHashOrPopState);
		window.addEventListener('popstate', onHashOrPopState);
		return () => {
			window.removeEventListener('hashchange', onHashOrPopState);
			window.removeEventListener('popstate', onHashOrPopState);
		};
	});
</script>

<SeoHead
	title="US State Safe-Passing Laws (3 Feet Law Directory) · 3 Feet Please"
	description="Search bicycle safe-passing laws across all 50 US states and D.C. by state name, 2-letter postal code, passing distance, or statute, with verified official source links."
	{canonicalUrl}
	{structuredData}
/>

<div class="bg-surface-950 text-surface-50 flex flex-1 flex-col">
	<!-- HERO -->
	<header
		class="bg-surface-950 text-surface-50 border-surface-800 grid border-b-2 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.85fr)]"
	>
		<div
			class="border-primary-500 flex flex-col justify-between gap-6 border-l-4 px-6 py-8 sm:px-10 lg:px-12 lg:py-10"
		>
			<div class="flex flex-col gap-3">
				<p
					class="text-primary-500 m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-bold tracking-[0.22em] uppercase"
				>
					<span class="bg-tertiary-500 h-2.5 w-2.5" aria-hidden="true"></span>
					<IconShieldCheck class="h-4 w-4 shrink-0" />
					<span>51 US jurisdictions · Statutory field guide</span>
				</p>

				<h1
					class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-5xl"
				>
					State safe-passing <span class="text-primary-500">laws.</span>
				</h1>

				<p class="text-surface-300 m-0 max-w-2xl text-base leading-snug font-medium text-balance">
					Every state handles overtaking cyclists differently — from three- and four-foot buffers to
					speed-scaled clearance and lane-change rules. Look up any state or D.C. by name, 2-letter
					postal code, or statute, then verify the official code text before you ride or advocate.
				</p>
			</div>

			<div
				class="border-surface-800 flex flex-wrap items-center justify-between gap-4 border-t pt-5"
			>
				<div class="flex flex-wrap gap-3">
					<a
						href="#laws-search"
						class="bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 items-center justify-center gap-2 px-7 py-4 text-sm font-black tracking-wide uppercase transition hover:no-underline"
					>
						<span>Find a state law</span>
						<IconArrowRight class="h-4 w-4 shrink-0" />
					</a>
					<a
						href="/learn/safer-cycling-better-messages"
						class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center justify-center gap-2 border-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase transition hover:no-underline"
					>
						<span>Safety research report</span>
						<IconArrowRight class="h-4 w-4 shrink-0" />
					</a>
				</div>
			</div>
		</div>

		<div
			class="bg-surface-900 text-surface-50 border-surface-800 border-t-secondary-500 flex flex-col justify-between gap-6 border-t-4 px-6 py-7 sm:px-10 lg:border-l-2 lg:px-10 lg:py-8"
		>
			<div class="flex items-baseline justify-between gap-4">
				<span class="text-primary-500 text-xs font-black tracking-[0.22em] uppercase">
					National snapshot · {THREE_FEET_LAWS_LAST_REVIEWED} baseline
				</span>
				<span
					class="text-primary-500 text-3xl leading-none font-black tracking-tighter italic tabular-nums sm:text-4xl"
				>
					{lawCounts.all}
				</span>
			</div>

			<dl class="border-surface-800 m-0 grid grid-cols-3 gap-4 border-t-2 pt-5">
				<div class="border-primary-500 border-t-2 pt-2">
					<dt class="text-surface-300 text-xs font-bold tracking-[0.14em] uppercase">
						Passing rule
					</dt>
					<dd
						class="text-surface-50 m-0 mt-1 text-2xl leading-none font-black italic tabular-nums sm:text-3xl"
					>
						{lawCounts.rule}
					</dd>
				</div>
				<div class="border-secondary-500 border-t-2 pt-2">
					<dt class="text-surface-300 text-xs font-bold tracking-[0.14em] uppercase">
						Higher buffer
					</dt>
					<dd
						class="text-surface-50 m-0 mt-1 text-2xl leading-none font-black italic tabular-nums sm:text-3xl"
					>
						{String(lawCounts.fourFootPlus).padStart(2, '0')}
					</dd>
				</div>
				<div class="border-tertiary-500 border-t-2 pt-2">
					<dt class="text-surface-300 text-xs font-bold tracking-[0.14em] uppercase">
						General rule
					</dt>
					<dd
						class="text-surface-50 m-0 mt-1 text-2xl leading-none font-black italic tabular-nums sm:text-3xl"
					>
						{String(lawCounts['no-specific-law']).padStart(2, '0')}
					</dd>
				</div>
			</dl>

			<div class="border-surface-800 flex items-center justify-between gap-3 border-t pt-4">
				<div
					class="h-1.5 flex-1 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_28px,transparent_28px_48px)]"
					aria-hidden="true"
				></div>
				<span
					class="text-surface-300 text-[11px] font-black tracking-[0.2em] uppercase tabular-nums"
				>
					3FT · 4FT · SAFE BUFFER
				</span>
			</div>
		</div>
	</header>

	<!-- VISITOR US STATE QUICK JUMP -->
	{#if visitorLaw}
		<section
			aria-labelledby="visitor-state-heading"
			class="bg-surface-900 border-surface-800 border-l-tertiary-500 flex flex-wrap items-center justify-between gap-4 border-b-2 border-l-4 px-6 py-4 sm:px-10 lg:px-12"
		>
			<div class="flex min-w-0 flex-col gap-1">
				<p
					class="text-primary-500 m-0 flex items-center gap-2 text-xs font-black tracking-[0.2em] uppercase"
				>
					<IconMapPin class="h-3.5 w-3.5 shrink-0" />
					<span>Quick jump · {data.visitorLocationLabel || visitorLaw.state}</span>
				</p>
				<h2
					id="visitor-state-heading"
					class="text-surface-50! m-0 text-base font-black uppercase sm:text-lg"
				>
					{visitorLaw.state} ({visitorLaw.stateCode}):
					<span class="text-primary-500">{visitorLaw.distance}</span>
					<span class="text-surface-300 text-xs font-bold tracking-wider">
						· {visitorLaw.statute}
					</span>
				</h2>
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<a
					href={`#${visitorLaw.slug}`}
					onclick={(event) => jumpToJurisdiction(visitorLaw, event)}
					class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline"
				>
					<span>Jump to {visitorLaw.state} ({visitorLaw.stateCode})</span>
					<IconArrowRight class="h-4 w-4 shrink-0" />
				</a>
			</div>
		</section>
	{/if}

	<!-- DIRECTORY CONTROLS + LIST -->
	<section
		id="laws-directory"
		aria-labelledby="laws-directory-heading"
		class="bg-surface-950 border-surface-800 flex-1 border-b-2 px-6 py-8 sm:px-10 lg:px-12 lg:py-10"
	>
		<div class="flex flex-col gap-6">
			<div class="flex flex-wrap items-end justify-between gap-4">
				<div class="flex flex-col gap-1.5">
					<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
						Interactive lookup
					</p>
					<h2
						id="laws-directory-heading"
						class="text-surface-50! m-0 text-2xl leading-tight font-black uppercase italic sm:text-3xl"
					>
						All 50 states &amp; District of Columbia
					</h2>
				</div>
				<p class="text-surface-400 m-0 text-xs font-bold tracking-[0.16em] uppercase">
					educational summary · not legal advice
				</p>
			</div>

			<!-- SEARCH + STATUS FILTERS -->
			<div
				class="bg-surface-900 border-surface-800 grid gap-4 border-2 p-4 sm:p-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center"
			>
				<div class="flex flex-col gap-1.5">
					<label
						for="laws-search"
						class="text-surface-300 text-xs font-black tracking-[0.18em] uppercase"
					>
						Search by state, 2-letter postal code, distance, or statute
					</label>
					<div
						class="border-surface-500 focus-within:border-primary-500 bg-surface-950 flex items-center border-2"
					>
						<span class="text-surface-300 pl-3.5" aria-hidden="true">
							<IconSearch class="h-4 w-4 shrink-0" />
						</span>
						<input
							id="laws-search"
							type="search"
							value={lawQuery}
							oninput={handleQueryInput}
							placeholder="Try UT, NY, DC, Virginia, 4 feet, or 41-6a-706.5"
							autocomplete="off"
							spellcheck="false"
							class="text-surface-50 placeholder:text-surface-400 min-h-11 w-full scroll-mt-[calc(var(--app-header-height,5rem)+5rem)] border-0 bg-transparent px-3 py-2.5 text-sm font-semibold focus:ring-0 focus:outline-none sm:text-base"
						/>
						{#if lawQuery}
							<button
								type="button"
								aria-label="Clear law search"
								onclick={clearLawQuery}
								class="text-surface-300 hover:bg-surface-800 hover:text-primary-500 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center transition"
							>
								<IconX class="h-4 w-4" />
							</button>
						{/if}
					</div>
				</div>

				<div class="flex flex-col gap-1.5">
					<span class="text-surface-300 text-xs font-black tracking-[0.18em] uppercase">
						Rule category
					</span>
					<div
						class="flex flex-wrap items-center gap-2"
						role="group"
						aria-label="Filter jurisdictions by rule status"
					>
						<button
							type="button"
							aria-pressed={lawFilter === 'all'}
							onclick={() => selectFilter('all')}
							class="inline-flex min-h-11 items-center gap-2 border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {lawFilter ===
							'all'
								? 'border-primary-500 bg-surface-950 text-primary-500'
								: 'border-surface-500 bg-surface-950 text-surface-200 hover:border-surface-300 hover:text-surface-50'}"
						>
							<span>All</span>
							<span class="tabular-nums">({lawCounts.all})</span>
						</button>
						<button
							type="button"
							aria-pressed={lawFilter === 'rule'}
							onclick={() => selectFilter('rule')}
							class="inline-flex min-h-11 items-center gap-2 border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {lawFilter ===
							'rule'
								? 'border-primary-500 bg-surface-950 text-primary-500'
								: 'border-surface-500 bg-surface-950 text-surface-200 hover:border-surface-300 hover:text-surface-50'}"
						>
							<span>Passing rule</span>
							<span class="tabular-nums">({lawCounts.rule})</span>
						</button>
						<button
							type="button"
							aria-pressed={lawFilter === 'no-specific-law'}
							onclick={() => selectFilter('no-specific-law')}
							class="inline-flex min-h-11 items-center gap-2 border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {lawFilter ===
							'no-specific-law'
								? 'border-primary-500 bg-surface-950 text-primary-500'
								: 'border-surface-500 bg-surface-950 text-surface-200 hover:border-surface-300 hover:text-surface-50'}"
						>
							<span>No specific distance</span>
							<span class="tabular-nums">({lawCounts['no-specific-law']})</span>
						</button>
						{#if hasActiveFilters}
							<button
								type="button"
								onclick={resetDirectoryFilters}
								class="border-surface-500 text-surface-100 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-1.5 border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition"
							>
								<IconRotateCcw class="h-3.5 w-3.5 shrink-0" />
								<span>Show all 51</span>
							</button>
						{/if}
					</div>
				</div>
			</div>

			<!-- LIVE SUMMARY BAR -->
			<div
				class="border-surface-800 flex flex-wrap items-center justify-between gap-2 border-b pb-3 text-xs font-bold tracking-[0.16em] uppercase"
				aria-live="polite"
			>
				<span class="text-surface-200 tabular-nums">
					Showing {filteredLaws.length} of {THREE_FEET_LAWS.length}
					{filteredLaws.length === 1 ? 'jurisdiction' : 'jurisdictions'}
				</span>
				<span class="text-surface-400">
					Baseline: {THREE_FEET_LAWS_SOURCE_FILE} ({THREE_FEET_LAWS_LAST_REVIEWED}) + verified code
					links
				</span>
			</div>

			<!-- JURISDICTION ROWS -->
			{#if filteredLaws.length}
				<div class="border-surface-800 border-t-2">
					{#each filteredLaws as law (law.stateCode)}
						<details
							id={law.slug}
							open={isLawOpen(law)}
							ontoggle={(event) => handleDetailsToggle(law, event)}
							class="group border-surface-800 bg-surface-950 open:bg-surface-900 scroll-mt-24 border-b transition-colors"
						>
							<summary
								class="hover:bg-surface-900 grid min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-4 sm:grid-cols-[minmax(13rem,1.3fr)_minmax(10rem,1.15fr)_minmax(12rem,auto)_auto] sm:px-6 [&::-webkit-details-marker]:hidden"
							>
								<span class="flex min-w-0 items-center gap-3">
									<span
										class="border-surface-700 bg-surface-900 text-primary-500 inline-flex h-8 w-10 shrink-0 items-center justify-center border text-xs font-black tracking-wider uppercase tabular-nums"
									>
										{law.stateCode}
									</span>
									<span class="text-surface-50 truncate text-base font-black uppercase sm:text-lg">
										{law.state}
									</span>
								</span>

								<span
									class="text-primary-500 text-sm font-black tracking-wide uppercase sm:text-base"
								>
									{law.distance}
								</span>

								<span
									class="inline-flex w-fit items-center border px-2.5 py-1 text-[11px] font-bold tracking-[0.14em] uppercase {statusBadgeClasses(
										law.status
									)}"
								>
									{lawStatusLabel(law.status)}
								</span>

								<span class="text-primary-500 justify-self-end" aria-hidden="true">
									<IconChevronDown
										class="h-4 w-4 shrink-0 transition-transform duration-150 group-open:rotate-180"
									/>
								</span>
							</summary>

							<div class="border-surface-800 border-t px-4 py-5 sm:px-6 sm:pl-[4.75rem]">
								<p class="text-surface-200 m-0 max-w-3xl text-sm leading-relaxed sm:text-base">
									{law.summary}
								</p>

								<dl
									class="border-surface-800 bg-surface-950 mt-4 grid gap-4 border p-4 sm:grid-cols-3"
								>
									<div>
										<dt class="text-surface-400 text-[11px] font-bold tracking-[0.16em] uppercase">
											Statute / Regulation
										</dt>
										<dd class="text-surface-50 m-0 mt-1 text-sm font-bold">
											{law.statute}
										</dd>
									</div>
									<div>
										<dt class="text-surface-400 text-[11px] font-bold tracking-[0.16em] uppercase">
											Minimum clearance
										</dt>
										<dd class="text-surface-50 m-0 mt-1 text-sm font-bold">
											{law.distance}
										</dd>
									</div>
									<div>
										<dt class="text-surface-400 text-[11px] font-bold tracking-[0.16em] uppercase">
											Enacted / Standard
										</dt>
										<dd class="text-surface-50 m-0 mt-1 text-sm font-bold tabular-nums">
											{law.passed ? `Enacted ${law.passed}` : lawStatusLabel(law.status)}
										</dd>
									</div>
								</dl>

								<div class="mt-4 flex flex-wrap items-center gap-3">
									<a
										href={law.sourceUrl}
										target="_blank"
										rel="noopener noreferrer"
										class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2 text-xs font-black tracking-[0.14em] uppercase transition hover:no-underline"
									>
										<span>Official source · {law.sourceLabel}</span>
										<IconExternalLink class="h-4 w-4 shrink-0" />
									</a>

									<a
										href={`?state=${law.stateCode}#${law.slug}`}
										onclick={(event) => isolateJurisdiction(law, event)}
										class="border-surface-500 text-surface-200 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-2 border-2 px-3.5 py-2 text-xs font-bold tracking-[0.14em] uppercase transition hover:no-underline"
									>
										<span>Share {law.stateCode} link</span>
									</a>
								</div>
							</div>
						</details>
					{/each}
				</div>
			{:else}
				<div
					class="border-surface-800 bg-surface-900 flex flex-col items-start gap-4 border-2 p-6 sm:p-8"
				>
					<p class="text-surface-200 m-0 text-base font-bold">
						No US states or D.C. matched “{lawQuery}” under the current filter.
					</p>
					<p class="text-surface-300 m-0 text-sm">
						Search any of the 50 US states or D.C. using a full name (Utah, District of Columbia),
						2-letter postal code (UT, NY, TX, DC), distance (3 feet, 4 feet), or statutory citation.
					</p>
					<button
						type="button"
						onclick={resetDirectoryFilters}
						class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2.5 text-xs font-black tracking-[0.16em] uppercase transition"
					>
						<IconRotateCcw class="h-4 w-4 shrink-0" />
						<span>Show all 51 jurisdictions</span>
					</button>
				</div>
			{/if}
		</div>
	</section>

	<!-- EDUCATIONAL DISCLAIMER -->
	<section
		aria-labelledby="laws-disclaimer-heading"
		class="bg-surface-900 text-surface-50 border-surface-800 border-t-tertiary-500 border-t-4 px-6 pt-8 pb-20 sm:px-10 lg:px-12 lg:pt-10 lg:pb-20"
	>
		<div class="grid gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,0.65fr)] lg:items-end">
			<div class="flex flex-col gap-3">
				<p class="text-primary-500 m-0 text-xs font-black tracking-[0.22em] uppercase">
					Read before relying on a summary
				</p>
				<h2
					id="laws-disclaimer-heading"
					class="text-surface-50! m-0 text-xl leading-tight font-black uppercase italic sm:text-2xl"
				>
					Educational reference — verify current legislative text
				</h2>
				<p class="text-surface-300 m-0 max-w-3xl text-sm leading-relaxed sm:text-base">
					This directory is an educational reference compiled from the {THREE_FEET_LAWS_LAST_REVIEWED}
					{THREE_FEET_LAWS_SOURCE_FILE} research snapshot with updated links to official state codes and
					municipal regulations. Legislatures amend traffic statutes, speed thresholds, and local ordinances
					over time, and courts may interpret exceptions differently by jurisdiction. Always check the
					linked legislature or transportation agency source for the current text.
					<strong class="text-surface-50">This page is not legal advice.</strong>
				</p>
			</div>

			<div class="flex flex-wrap gap-3 lg:justify-end">
				<a
					href="/3feetplease/laws"
					class="border-surface-500 text-surface-200 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2.5 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline"
				>
					<span>3 Feet Please campaign page</span>
					<IconArrowRight class="h-4 w-4 shrink-0" />
				</a>
				<a
					href="mailto:hi@3fp.org?subject=Safe-Passing%20Law%20Directory%20Update"
					class="border-surface-500 text-surface-200 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2.5 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline"
				>
					<span>Report a statute update</span>
				</a>
			</div>
		</div>
	</section>
</div>
