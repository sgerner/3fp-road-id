<script>
	import { browser } from '$app/env';
	import { afterNavigate, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import { onMount, untrack } from 'svelte';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import SafePassingLawsDirectory from '#lib/components/laws/SafePassingLawsDirectory.svelte';
	import ArticleAssistant from '#lib/components/learn/ArticleAssistant.svelte';
	import SeoHead from '#lib/components/seo/SeoHead.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import {
		THREE_FEET_LAWS,
		THREE_FEET_LAWS_LAST_REVIEWED,
		THREE_FEET_LAWS_NATIONAL_SOURCES,
		computeSafePassingLawCounts,
		normalizeLawStatusFilter
	} from '#lib/laws/safePassingLaws.js';
	import { buildAbsoluteUrl, buildCanonicalUrl } from '#lib/seo';

	/**
	 * @typedef {import('#lib/laws/safePassingLaws.js').SafePassingLawStatusFilter} SafePassingLawStatusFilter
	 */

	/** @type {{ data: { initialQuery?: string, initialStatus?: SafePassingLawStatusFilter, canEdit?: boolean, isProtectedCatalogArticle?: boolean, article?: Record<string, any> } }} */
	let { data } = $props();

	const assistant = getAssistantContext();
	const counts = computeSafePassingLawCounts(THREE_FEET_LAWS);

	let query = $state(untrack(() => data.initialQuery ?? ''));
	let statusFilter = $state(untrack(() => normalizeLawStatusFilter(data.initialStatus ?? 'all')));
	let routerReady = false;

	onMount(() => {
		routerReady = true;
	});

	afterNavigate(({ to }) => {
		const nextQuery = (to?.url.searchParams.get('q') || '').trim().slice(0, 160);
		const nextStatus = normalizeLawStatusFilter(to?.url.searchParams.get('status'));
		if (nextQuery !== query) query = nextQuery;
		if (nextStatus !== statusFilter) statusFilter = nextStatus;
	});

	/**
	 * @param {{ query: string, statusFilter: SafePassingLawStatusFilter }} next
	 */
	function syncUrlFilters(next) {
		if (!browser || !routerReady) return;
		const nextUrl = new URL(window.location.href);
		const trimmed = next.query.trim();
		if (trimmed) {
			nextUrl.searchParams.set('q', trimmed);
		} else {
			nextUrl.searchParams.delete('q');
		}
		if (next.statusFilter !== 'all') {
			nextUrl.searchParams.set('status', next.statusFilter);
		} else {
			nextUrl.searchParams.delete('status');
		}
		replaceState(nextUrl, page.state);
	}

	/**
	 * @param {MouseEvent} event
	 */
	function openLawAssistant(event) {
		assistant.open({
			mode: 'page',
			triggerEl: event.currentTarget instanceof HTMLElement ? event.currentTarget : null
		});
	}

	const pageTitle = 'State Safe-Passing Laws · 50 States & D.C. Directory · 3 Feet Please';
	const pageDescription = `Look up bicycle safe-passing laws, minimum buffer distances, and statute citations across all 50 U.S. states and Washington, D.C. (${counts.rule} specific passing rules and ${counts.noSpecificLaw} general-care jurisdictions as of ${THREE_FEET_LAWS_LAST_REVIEWED}; citing official state statutes, DMV handbooks, NCSL, and League of American Bicyclists).`;
	const canonicalUrl = $derived(buildCanonicalUrl(page.url));
	const structuredData = $derived({
		'@context': 'https://schema.org',
		'@type': 'Dataset',
		name: 'State Safe-Passing Laws Directory (50 U.S. States & D.C.)',
		description: pageDescription,
		url: buildAbsoluteUrl(page.url.origin, '/learn/safe-passing-laws'),
		temporalCoverage: THREE_FEET_LAWS_LAST_REVIEWED,
		dateModified: THREE_FEET_LAWS_LAST_REVIEWED,
		isBasedOn: THREE_FEET_LAWS_NATIONAL_SOURCES.map((source) => source.url),
		creator: {
			'@type': 'Organization',
			name: '3 Feet Please',
			url: buildAbsoluteUrl(page.url.origin, '/')
		}
	});
</script>

<SeoHead
	title={pageTitle}
	description={pageDescription}
	{canonicalUrl}
	ogType="article"
	{structuredData}
/>

<div>
	<!-- COMPACT SPLIT HERO (Lane Lines) -->
	<header class="bg-surface-950 border-surface-800 border-b-2 px-6 py-8 sm:px-10 lg:px-12">
		<div class="grid items-start gap-8 lg:grid-cols-12">
			<div class="border-primary-500 flex flex-col gap-4 border-l-4 pl-5 lg:col-span-8">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					50 States + D.C. · Statute Directory · Last Reviewed {THREE_FEET_LAWS_LAST_REVIEWED}
				</p>
				<h1
					class="text-surface-50! m-0 text-3xl leading-[0.94] font-black tracking-tight uppercase italic sm:text-5xl"
				>
					State safe-passing laws.
				</h1>
				<p class="text-surface-200 m-0 max-w-2xl text-base leading-relaxed sm:text-lg">
					Check the minimum bicycle passing buffer, lane-change rule, and statute citation where you
					ride or organize. As of our {THREE_FEET_LAWS_LAST_REVIEWED} legislative review, {counts.rule}
					jurisdictions define a specific passing rule and {counts.noSpecificLaw} rely on general due-care
					standards.
				</p>
				<div class="flex flex-wrap items-center gap-x-6 gap-y-2 pt-1 text-xs font-bold uppercase">
					<span class="text-surface-100">
						<strong class="text-primary-500 font-black tabular-nums">{counts.all}</strong> Jurisdictions
					</span>
					<span class="text-surface-700" aria-hidden="true">/</span>
					<span class="text-surface-100">
						<strong class="text-secondary-400 font-black tabular-nums">{counts.rule}</strong> Specific
						Passing Rules
					</span>
					<span class="text-surface-700" aria-hidden="true">/</span>
					<span class="text-surface-100">
						<strong class="text-warning-400 font-black tabular-nums">{counts.noSpecificLaw}</strong> No
						Specific Distance
					</span>
					<span class="text-surface-700" aria-hidden="true">/</span>
					<span class="text-surface-200">
						As of <strong class="text-tertiary-400 font-black tabular-nums"
							>{THREE_FEET_LAWS_LAST_REVIEWED}</strong
						>
					</span>
				</div>
				<div class="text-surface-300 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
					<span class="font-bold tracking-wider uppercase">Official references:</span>
					{#each THREE_FEET_LAWS_NATIONAL_SOURCES.slice(0, 2) as refSource (refSource.url)}
						<a
							href={refSource.url}
							target="_blank"
							rel="noopener noreferrer"
							class="text-primary-400 hover:text-primary-300 inline-flex items-center gap-1 font-semibold underline pointer-coarse:min-h-11"
						>
							<span>{refSource.label}</span>
							<IconExternalLink class="h-3.5 w-3.5 shrink-0" />
						</a>
					{/each}
				</div>
			</div>

			<LandmarkAside
				class="border-tertiary-500 bg-surface-900 flex flex-col gap-4 border-t-4 p-5 lg:col-span-4"
				ariaLabel="Campaign planning and AI law lookup"
			>
				<p class="text-tertiary-400 m-0 text-xs font-bold tracking-[0.2em] uppercase">
					Pair Law With Action
				</p>
				<p class="text-surface-200 m-0 text-sm leading-relaxed">
					Planning local signage, driver outreach, or rider education? Pair your state statute with
					the evidence review and copy-safe campaign templates.
				</p>
				<div class="flex flex-col gap-2.5 sm:flex-row lg:flex-col">
					<a
						href="/learn/safer-cycling-better-messages"
						class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center justify-between gap-2 px-4 py-2.5 text-xs font-black tracking-wider uppercase transition hover:no-underline"
					>
						<span>Safer Cycling Report</span>
						<IconArrowRight class="h-4 w-4 shrink-0" />
					</a>
					<button
						type="button"
						onclick={openLawAssistant}
						class="border-surface-500 bg-surface-950 text-surface-100 hover:border-primary-500 hover:text-primary-400 inline-flex min-h-11 items-center justify-between gap-2 border px-4 py-2.5 text-xs font-black tracking-wider uppercase transition"
					>
						<span>Ask About State Laws</span>
						<IconSparkles class="h-4 w-4 shrink-0" />
					</button>
				</div>
			</LandmarkAside>
		</div>
	</header>

	<SafePassingLawsDirectory
		entries={THREE_FEET_LAWS}
		bind:query
		bind:statusFilter
		variant="learn"
		onFilterChange={syncUrlFilters}
	/>

	<div class="bg-surface-950 border-surface-800 border-t-2 px-6 py-8 sm:px-10 lg:px-12">
		<ArticleAssistant articleSlug="safe-passing-laws" articleTitle="State Safe-Passing Laws" />
	</div>
</div>
