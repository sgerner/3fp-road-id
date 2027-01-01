<script>
	let { data } = $props();
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import DirectoryMapExplorer from '#lib/components/map/DirectoryMapExplorer.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import RovingTab from '#lib/components/ui/RovingTab.svelte';
	import RovingTabList from '#lib/components/ui/RovingTabList.svelte';
	import { DIRECTORY_STATES_BY_COUNTRY } from '#lib/geo/usStates';
	import { isValidLatLng } from '#lib/map/leaflet';
	import {
		applyGroupsUrlState,
		createDirectoryUrlSyncController,
		isFocusInsideContainer,
		normalizeDirectoryView,
		parseGroupsUrlState,
		resolveGroupMapBadge,
		resolveSyncedInputValue
	} from '#lib/url/directoryUrlState';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconSlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconMaximize2 from '@lucide/svelte/icons/maximize-2';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconLoader2 from '@lucide/svelte/icons/loader-circle';
	import IconX from '@lucide/svelte/icons/x';
	import { onDestroy, tick } from 'svelte';
	import { fade } from 'svelte/transition';
	import { navigating, page as appPage } from '$app/state';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { LAZY_IMAGE_PLACEHOLDER } from '#lib/media/lazyImage';
	import {
		hasActiveDistinctGroupCover,
		hasDistinctGroupCover,
		resolveDistinctGroupCoverUrl
	} from '#lib/groups/media.js';

	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	/**
	 * @param {string} url
	 */
	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	function getInitialFilters() {
		return data.filters ?? {};
	}
	function getInitialUrlState() {
		return parseGroupsUrlState(appPage.url.searchParams);
	}
	function getInitialFacetTab() {
		const initial = data.filters ?? {};
		const parsed = parseGroupsUrlState(appPage.url.searchParams);
		if ((initial.group_type_ids ?? parsed.group_type_ids ?? []).length > 0) return 'type';
		if ((initial.riding_discipline_ids ?? parsed.riding_discipline_ids ?? []).length > 0)
			return 'disciplines';
		if ((initial.audience_focus_ids ?? parsed.audience_focus_ids ?? []).length > 0)
			return 'audience';
		if ((initial.skill_level_ids ?? parsed.skill_level_ids ?? []).length > 0) return 'skills';
		return 'type';
	}
	const initialFilters = getInitialFilters();
	const initialUrlState = getInitialUrlState();
	const authRequired = $derived(
		appPage.url.searchParams.get('auth') === 'required' && !data?.user?.id
	);
	const heroGroup = $derived(
		(data.groups ?? []).find((group) => hasActiveDistinctGroupCover(group)) ??
			(data.groups ?? []).find((group) => hasDistinctGroupCover(group)) ??
			null
	);
	const heroCoverSource = $derived(resolveDistinctGroupCoverUrl(heroGroup));
	const rawHeroImage = $derived(
		heroCoverSource
			? optimizedImageUrl(heroCoverSource, { width: 1200, height: 736, quality: 68 })
			: ''
	);
	const heroImage = $derived(rawHeroImage && !failedImageUrls[rawHeroImage] ? rawHeroImage : '');
	const directoryTotalGroups = $derived(data.directoryTotalGroups ?? data.totalGroups ?? 0);
	const regionCount = $derived(data.regionCount ?? 0);

	let q = $state(initialFilters.q ?? initialUrlState.q ?? '');
	let country = $state(initialFilters.country ?? initialUrlState.country ?? '');
	let state_region = $state(initialFilters.state_region ?? initialUrlState.state_region ?? '');
	let sort = $state(initialFilters.sort || 'name');
	let view = $state(
		normalizeDirectoryView(initialFilters.view ?? initialUrlState.view, 'list') === 'map'
			? 'map'
			: 'list'
	);
	let group_type_ids = $state(
		(initialFilters.group_type_ids ?? initialUrlState.group_type_ids ?? []).slice()
	);
	let skill_level_ids = $state(
		(initialFilters.skill_level_ids ?? initialUrlState.skill_level_ids ?? []).slice()
	);
	let audience_focus_ids = $state(
		(initialFilters.audience_focus_ids ?? initialUrlState.audience_focus_ids ?? []).slice()
	);
	let riding_discipline_ids = $state(
		(initialFilters.riding_discipline_ids ?? initialUrlState.riding_discipline_ids ?? []).slice()
	);
	let page = $state(initialFilters.page || initialUrlState.page || 1);
	const limit = $derived(data.filters?.limit || 24);
	const totalPages = $derived(Math.max(1, Math.ceil((data.totalGroups ?? 0) / limit)));

	// Active category facet tab
	let activeFacetTab = $state(getInitialFacetTab());
	const showMap = $derived(view === 'map');
	let showMapLightbox = $state(false);
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let stateRegionInputEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let activeCategoryChipsEl = $state(null);
	/** @type {HTMLElement | undefined} */
	let groupCardsEl = $state();
	/** @type {HTMLElement | undefined} */
	let groupPaginationNavEl = $state();
	let scrollToCardsAfterSearch = $state(false);
	let scrollNavigationToken = 0;
	let mobileFiltersOpen = $state(false);

	const urlSync = createDirectoryUrlSyncController({ goto });

	/**
	 * @param {{ forceInputs?: boolean }} [options]
	 */
	function syncStateFromServer({ forceInputs = false } = {}) {
		const next = data.filters ?? {};
		const parsed = parseGroupsUrlState(appPage.url.searchParams);
		const nextQ = next.q ?? parsed.q ?? '';
		const nextStateRegion = next.state_region ?? parsed.state_region ?? '';
		q = resolveSyncedInputValue(q, nextQ, searchInputEl, forceInputs);
		country = next.country ?? parsed.country ?? '';
		state_region = resolveSyncedInputValue(
			state_region,
			nextStateRegion,
			stateRegionInputEl,
			forceInputs
		);
		sort = next.sort || 'name';
		view = normalizeDirectoryView(next.view ?? parsed.view, 'list') === 'map' ? 'map' : 'list';
		group_type_ids = (next.group_type_ids ?? parsed.group_type_ids ?? []).slice();
		skill_level_ids = (next.skill_level_ids ?? parsed.skill_level_ids ?? []).slice();
		audience_focus_ids = (next.audience_focus_ids ?? parsed.audience_focus_ids ?? []).slice();
		riding_discipline_ids = (
			next.riding_discipline_ids ??
			parsed.riding_discipline_ids ??
			[]
		).slice();
		page = next.page || parsed.page || 1;
	}

	beforeNavigate((navigation) => {
		urlSync.handleBeforeNavigate(navigation, () => {
			scrollNavigationToken += 1;
			scrollToCardsAfterSearch = false;
		});
	});

	afterNavigate((navigation) => {
		urlSync.handleAfterNavigate(navigation, () => {
			scrollNavigationToken += 1;
			scrollToCardsAfterSearch = false;
			syncStateFromServer({ forceInputs: true });
		});
	});

	$effect(() => {
		// Track server filter payload and URL search params
		void data.filters;
		void appPage.url.search;
		if (urlSync.canSyncFromServer()) {
			syncStateFromServer();
		}
	});

	onDestroy(() => {
		urlSync.destroy();
	});

	function isNarrowViewport() {
		return (
			typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 1023px)')?.matches)
		);
	}

	/**
	 * @param {{ scrollToCards?: boolean }} [options]
	 */
	function scheduleApply(options = {}) {
		const { scrollToCards = false } = options;
		urlSync.scheduleApply(() => {
			if (!applyFilters(true, { scrollToCards }) && scrollToCards) {
				scrollToCardsAfterSearch = true;
			}
		});
	}

	/**
	 * @param {number} p
	 */
	function setPage(p) {
		if (!Number.isFinite(p) || navigating.to !== null) return;
		if (p < page && page <= 1) return;
		if (p > page && page >= totalPages) return;
		urlSync.cancelPendingApply();
		const nextPage = Math.min(Math.max(Math.trunc(p), 1), totalPages);
		if (nextPage === page) {
			const currentUrlPage = parseGroupsUrlState(new URL(window.location.href).searchParams).page;
			if (currentUrlPage === nextPage) return;
		}
		page = nextPage;
		applyFilters(false, { replace: false, scrollToCards: true });
	}

	/**
	 * @param {boolean} [resetPage]
	 * @param {{
	 *   sortOverride?: string;
	 *   viewOverride?: string;
	 *   replace?: boolean;
	 *   scrollToCards?: boolean;
	 * }} [options]
	 */
	function applyFilters(resetPage = true, options = {}) {
		const { sortOverride, viewOverride, replace = true, scrollToCards = false } = options;
		const token = ++scrollNavigationToken;
		scrollToCardsAfterSearch = false;
		if (resetPage) page = 1;

		return urlSync.navigate(
			(baseUrl) => {
				const nextView = viewOverride !== undefined ? viewOverride : view;
				let nextSort = '';
				if (sortOverride !== undefined) {
					nextSort = sortOverride;
				} else if ((country || '').trim() || (state_region || '').trim()) {
					nextSort = '';
				} else if (sort === 'name' && baseUrl.searchParams.get('sort') === 'name') {
					nextSort = 'name';
				}

				return applyGroupsUrlState(baseUrl, {
					q,
					country,
					state_region,
					group_type_ids,
					skill_level_ids,
					audience_focus_ids,
					riding_discipline_ids,
					sort: nextSort,
					view: nextView,
					page
				});
			},
			{
				replace,
				onSettled: () => {
					if (scrollToCards && token === scrollNavigationToken) {
						scrollToCardsAfterSearch = true;
					}
				}
			}
		);
	}

	/**
	 * @param {Event} event
	 */
	function handleSearchInput(event) {
		void event;
		scheduleApply();
	}

	function flushSearch() {
		urlSync.cancelPendingApply();
		applyFilters(true);
	}

	async function clearSearch() {
		urlSync.cancelPendingApply();
		q = '';
		applyFilters(true);
		await tick();
		searchInputEl?.focus();
	}

	function handleCountryChange() {
		state_region = '';
		urlSync.cancelPendingApply();
		applyFilters(true);
	}

	function handleRegionSelectChange() {
		urlSync.cancelPendingApply();
		applyFilters(true);
	}

	function scrollToGroupCards() {
		if (!groupCardsEl || isFocusInsideContainer(groupPaginationNavEl)) return;
		const reduceMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
		groupCardsEl.scrollIntoView({
			behavior: reduceMotion ? 'instant' : 'smooth',
			block: 'start'
		});
	}

	function handleSearchButtonClick() {
		urlSync.cancelPendingApply();
		if (!applyFilters(true, { scrollToCards: true })) {
			scrollToCardsAfterSearch = true;
		}
	}

	function toggleMapView() {
		urlSync.cancelPendingApply();
		const nextView = view === 'map' ? 'list' : 'map';
		if (nextView !== 'map') {
			showMapLightbox = false;
		}
		view = nextView;
		applyFilters(false, { viewOverride: nextView });
	}

	/**
	 * @param {string} nextSort
	 */
	function setSortMode(nextSort) {
		urlSync.cancelPendingApply();
		if (nextSort === 'proximity') {
			country = '';
			state_region = '';
			sort = 'proximity';
			applyFilters(true, { sortOverride: '' });
			return;
		}
		sort = 'name';
		applyFilters(true, { sortOverride: 'name' });
	}

	async function clearAll() {
		urlSync.cancelPendingApply();
		const shouldDisableProximity = Boolean(data.proximityActive || country || state_region);
		q = '';
		country = '';
		state_region = '';
		sort = 'name';
		group_type_ids = [];
		skill_level_ids = [];
		audience_focus_ids = [];
		riding_discipline_ids = [];
		applyFilters(true, { sortOverride: shouldDisableProximity ? 'name' : '' });
		await tick();
		searchInputEl?.focus();
	}

	function toggleType(id) {
		const s = new Set(group_type_ids);
		if (s.has(id)) s.delete(id);
		else s.add(id);
		group_type_ids = Array.from(s);
		scheduleApply({ scrollToCards: isNarrowViewport() });
	}

	function toggleSkill(id) {
		const s = new Set(skill_level_ids);
		if (s.has(id)) s.delete(id);
		else s.add(id);
		skill_level_ids = Array.from(s);
		scheduleApply({ scrollToCards: isNarrowViewport() });
	}

	function toggleAudience(id) {
		const s = new Set(audience_focus_ids);
		if (s.has(id)) s.delete(id);
		else s.add(id);
		audience_focus_ids = Array.from(s);
		scheduleApply({ scrollToCards: isNarrowViewport() });
	}

	function toggleDiscipline(id) {
		const s = new Set(riding_discipline_ids);
		if (s.has(id)) s.delete(id);
		else s.add(id);
		riding_discipline_ids = Array.from(s);
		scheduleApply({ scrollToCards: isNarrowViewport() });
	}

	const activeFilterCount = $derived(
		(q.trim() ? 1 : 0) +
			(country ? 1 : 0) +
			(state_region.trim() ? 1 : 0) +
			group_type_ids.length +
			skill_level_ids.length +
			audience_focus_ids.length +
			riding_discipline_ids.length
	);
	const secondaryFilterCount = $derived(
		(country ? 1 : 0) +
			(state_region.trim() ? 1 : 0) +
			group_type_ids.length +
			skill_level_ids.length +
			audience_focus_ids.length +
			riding_discipline_ids.length
	);
	/**
	 * Filters facet options to hide zero-match chips when `data.facet_counts` is populated,
	 * while always keeping currently selected options visible.
	 *
	 * @param {'group_types' | 'riding_disciplines' | 'audience_focuses' | 'skill_levels'} facetKey
	 * @param {Array<{ id: number; name: string }>} options
	 * @param {number[]} selectedIds
	 */
	function getVisibleFacetOptions(facetKey, options = [], selectedIds = []) {
		const countsMap = data.facet_counts?.[facetKey];
		const hasCounts = Boolean(countsMap && Object.keys(countsMap).length > 0);
		if (!hasCounts) return options;
		return options.filter(
			(option) => selectedIds.includes(option.id) || Number(countsMap?.[option.id] ?? 0) > 0
		);
	}

	/**
	 * @param {'type' | 'disciplines' | 'audience' | 'skills'} tabKey
	 */
	function clearFacetSelections(tabKey) {
		if (tabKey === 'type') group_type_ids = [];
		else if (tabKey === 'disciplines') riding_discipline_ids = [];
		else if (tabKey === 'audience') audience_focus_ids = [];
		else if (tabKey === 'skills') skill_level_ids = [];
		scheduleApply({ scrollToCards: isNarrowViewport() });
	}

	/**
	 * @param {'type' | 'disciplines' | 'audience' | 'skills'} tabKey
	 * @param {number} id
	 */
	function toggleFacetOption(tabKey, id) {
		if (tabKey === 'type') toggleType(id);
		else if (tabKey === 'disciplines') toggleDiscipline(id);
		else if (tabKey === 'audience') toggleAudience(id);
		else if (tabKey === 'skills') toggleSkill(id);
	}

	/**
	 * @param {'type' | 'disciplines' | 'audience' | 'skills'} tabKey
	 * @param {number} id
	 * @param {number} chipIndex
	 */
	async function removeActiveCategoryChip(tabKey, id, chipIndex) {
		toggleFacetOption(tabKey, id);
		await tick();
		const remainingChips = activeCategoryChipsEl
			? Array.from(activeCategoryChipsEl.querySelectorAll('button'))
			: [];
		if (remainingChips.length > 0) {
			const targetIndex = Math.min(chipIndex, remainingChips.length - 1);
			remainingChips[targetIndex]?.focus();
			return;
		}
		searchInputEl?.focus();
	}

	const facetTabs = $derived.by(() => [
		{
			key: /** @type {const} */ ('type'),
			facetKey: /** @type {const} */ ('group_types'),
			label: 'Type',
			allLabel: 'All Types',
			tabId: 'groups-facet-tab-type',
			panelId: 'groups-facet-panel-type',
			selectedIds: group_type_ids,
			visibleOptions: getVisibleFacetOptions('group_types', data.group_types || [], group_type_ids)
		},
		{
			key: /** @type {const} */ ('disciplines'),
			facetKey: /** @type {const} */ ('riding_disciplines'),
			label: 'Disciplines',
			allLabel: 'All Disciplines',
			tabId: 'groups-facet-tab-disciplines',
			panelId: 'groups-facet-panel-disciplines',
			selectedIds: riding_discipline_ids,
			visibleOptions: getVisibleFacetOptions(
				'riding_disciplines',
				data.riding_disciplines || [],
				riding_discipline_ids
			)
		},
		{
			key: /** @type {const} */ ('audience'),
			facetKey: /** @type {const} */ ('audience_focuses'),
			label: 'Audience',
			allLabel: 'All Audiences',
			tabId: 'groups-facet-tab-audience',
			panelId: 'groups-facet-panel-audience',
			selectedIds: audience_focus_ids,
			visibleOptions: getVisibleFacetOptions(
				'audience_focuses',
				data.audience_focuses || [],
				audience_focus_ids
			)
		},
		{
			key: /** @type {const} */ ('skills'),
			facetKey: /** @type {const} */ ('skill_levels'),
			label: 'Skills',
			allLabel: 'All Skills',
			tabId: 'groups-facet-tab-skills',
			panelId: 'groups-facet-panel-skills',
			selectedIds: skill_level_ids,
			visibleOptions: getVisibleFacetOptions(
				'skill_levels',
				data.skill_levels || [],
				skill_level_ids
			)
		}
	]);

	const facetTabValues = $derived(facetTabs.map((tab) => tab.key));
	const currentFacetTab = $derived(
		facetTabs.find((tab) => tab.key === activeFacetTab) ?? facetTabs[0]
	);

	const activeCategoryChips = $derived.by(() => {
		/** @type {Array<{ uid: string; tabKey: 'type' | 'disciplines' | 'audience' | 'skills'; facetLabel: string; id: number; name: string }>} */
		const chips = [];
		const collect = (
			/** @type {'type' | 'disciplines' | 'audience' | 'skills'} */ tabKey,
			/** @type {string} */ facetLabel,
			/** @type {number[]} */ selectedIds,
			/** @type {Array<{ id: number; name: string }>} */ catalog
		) => {
			for (const id of selectedIds) {
				const found = catalog.find((item) => item.id === id);
				if (found) {
					chips.push({
						uid: `${tabKey}-${id}`,
						tabKey,
						facetLabel,
						id,
						name: found.name
					});
				}
			}
		};
		collect('type', 'Type', group_type_ids, data.group_types || []);
		collect('disciplines', 'Discipline', riding_discipline_ids, data.riding_disciplines || []);
		collect('audience', 'Audience', audience_focus_ids, data.audience_focuses || []);
		collect('skills', 'Skill', skill_level_ids, data.skill_levels || []);
		return chips;
	});
	const hasAppliedFilters = $derived(
		Boolean(
			data.filters?.q ||
			data.filters?.country ||
			data.filters?.state_region ||
			data.filters?.group_type_ids?.length ||
			data.filters?.skill_level_ids?.length ||
			data.filters?.audience_focus_ids?.length ||
			data.filters?.riding_discipline_ids?.length
		)
	);
	const hasClearableScope = $derived(activeFilterCount > 0 || Boolean(data.proximityActive));
	const showSortControls = $derived(
		Boolean(data.proximityActive || appPage.url.searchParams.get('sort') === 'name')
	);
	const totalGroupsCount = $derived(data.totalGroups ?? 0);
	const groupsFilterKey = $derived(appPage.url.search);
	const groupsStatusMessage = $derived.by(() => {
		if (data.error) return data.error;
		const countLabel = `${totalGroupsCount} ${totalGroupsCount === 1 ? 'group' : 'groups'}`;
		if (totalGroupsCount === 0) return `${countLabel}. No groups match that filter yet.`;
		return countLabel;
	});

	function filterChipClass(active) {
		const base =
			'inline-flex items-center justify-center px-3 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition cursor-pointer pointer-coarse:min-h-11 pointer-coarse:min-w-11';
		return active
			? `${base} bg-primary-500 text-surface-950`
			: `${base} bg-surface-950 text-surface-50 hover:bg-tertiary-500 hover:text-surface-950`;
	}

	const hasStateList = $derived(Boolean(DIRECTORY_STATES_BY_COUNTRY[country]?.length));

	const groupMapItems = $derived(
		(data.mapPoints || [])
			.filter((g) => isValidLatLng(g?.latitude, g?.longitude))
			.map((g) => ({
				id: g.id ?? g.slug,
				lat: Number(g.latitude),
				lng: Number(g.longitude),
				title: g.name || 'Cycling group',
				subtitle: [g.city ? `${g.city}, ${g.state_region || ''}`.trim() : g.state_region, g.country]
					.filter(Boolean)
					.join(' · '),
				badge: resolveGroupMapBadge(g, data.group_types || [], data.group_types_map || {}),
				href: `/groups/${g.slug}`,
				ctaLabel: 'View group'
			}))
	);

	$effect(() => {
		if (!showMap && showMapLightbox) {
			showMapLightbox = false;
		}
	});

	$effect(() => {
		if (!scrollToCardsAfterSearch) return;
		if (navigating.to !== null) return;
		scrollToCardsAfterSearch = false;
		if (isFocusInsideContainer(groupPaginationNavEl)) return;
		setTimeout(() => scrollToGroupCards(), 10);
	});

	function groupPlace(group) {
		return (
			[group?.city, group?.state_region].filter(Boolean).join(', ') ||
			group?.country ||
			'Location coming soon'
		);
	}
</script>

<PageTitle
	title="Groups"
	description="Discover clubs, teams, and advocacy organizations that match where and how you ride."
/>

<div class="text-surface-50 -m-4 flex flex-col overflow-x-clip">
	{#if authRequired}
		<section
			class="bg-tertiary-500 text-surface-950 flex flex-wrap items-center justify-between gap-4 px-6 py-5 sm:px-10 lg:px-14"
		>
			<div>
				<p class="m-0 text-sm font-black tracking-wide uppercase">Sign in to continue</p>
				<p class="m-0 mt-1 text-sm font-medium">We'll return you to the page you requested.</p>
			</div>
			<button
				type="button"
				class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 px-5 py-3 text-xs font-black tracking-wide uppercase transition pointer-coarse:min-h-11"
				onclick={() => window.dispatchEvent(new Event('open-login'))}
			>
				Sign in
			</button>
		</section>
	{/if}
	<!-- HERO (toned-down secondary landing header) -->
	<section
		class="bg-surface-950 border-surface-800 border-b-2"
		aria-labelledby="groups-hero-heading"
	>
		<div class="grid lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.85fr)]">
			<div
				class="border-primary-500 flex flex-col justify-between gap-3 border-l-4 px-4 py-3.5 sm:gap-5 sm:px-10 sm:py-6 lg:gap-7 lg:px-12 lg:py-10"
			>
				<div class="flex flex-col gap-1.5 sm:gap-2.5 lg:gap-3">
					<p
						class="text-primary-500 m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-bold tracking-[0.2em] uppercase sm:gap-x-2.5 sm:text-xs sm:tracking-[0.22em]"
					>
						<span class="bg-tertiary-500 h-2 w-2 sm:h-2.5 sm:w-2.5" aria-hidden="true"></span>
						<span>Cycling communities</span>
					</p>

					<h1
						id="groups-hero-heading"
						class="text-surface-50! m-0 text-[1.4rem] leading-[1.04] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-4xl lg:text-5xl lg:leading-[0.92]"
					>
						Find the people who make <span class="text-primary-500">riding better.</span>
					</h1>
					<p
						class="text-surface-300 m-0 line-clamp-2 max-w-xl text-xs leading-snug font-medium sm:line-clamp-none sm:text-base lg:text-lg"
					>
						Discover clubs, teams, and advocacy organizations that match where—and how—you ride.
					</p>
				</div>

				<div
					class="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-6"
				>
					<div class="flex flex-wrap gap-1.5 sm:gap-3">
						<a
							href="#group-list"
							class="group bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-black tracking-wide uppercase transition hover:no-underline sm:gap-2.5 sm:px-5 sm:py-3 sm:text-sm"
						>
							Explore groups
							<IconArrowRight
								class="h-3.5 w-3.5 transition group-hover:translate-x-1 sm:h-4 sm:w-4"
							/>
						</a>
						<a
							href="/groups/new"
							class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center justify-center gap-1.5 border-2 px-2.5 py-2 text-[11px] font-black tracking-wide uppercase transition hover:no-underline sm:gap-2 sm:px-5 sm:py-3 sm:text-sm"
						>
							<IconPlus class="h-3.5 w-3.5 sm:h-4 sm:w-4" /> Start a group
						</a>
					</div>

					<dl
						class="border-surface-800 m-0 grid grid-cols-3 gap-3 border-t pt-2.5 sm:flex sm:flex-wrap sm:items-center sm:gap-6 sm:border-t-0 sm:pt-0"
						aria-label="Directory statistics"
					>
						{#each [{ value: directoryTotalGroups, label: 'Groups' }, { value: regionCount, label: 'Regions' }, { value: data.group_types?.length || 0, label: 'Types' }] as stat (stat.label)}
							<div class="border-surface-700 border-l-2 pl-2 sm:pl-3">
								<dd
									class="text-primary-500 m-0 text-lg leading-none font-black italic tabular-nums sm:text-3xl"
								>
									{stat.value}
								</dd>
								<dt
									class="text-surface-400 mt-0.5 text-[0.625rem] font-bold tracking-[0.14em] uppercase sm:mt-1 sm:text-[0.68rem] sm:tracking-[0.18em]"
								>
									{stat.label}
								</dt>
							</div>
						{/each}
					</dl>
				</div>
			</div>

			<div
				class="bg-surface-900 border-surface-800 relative hidden min-h-[16rem] border-l-2 lg:block"
			>
				<!-- The hero is hidden below lg; the source keeps phones from downloading it. -->
				<picture>
					<source
						media="(min-width: 64rem)"
						srcset={(heroImage || '/images/default-ride.webp').replaceAll(' ', '%20')}
					/>
					<img
						src={LAZY_IMAGE_PLACEHOLDER}
						alt={heroGroup ? heroGroup.name : 'Cyclists riding together'}
						class="absolute inset-0 h-full w-full object-cover opacity-85"
						width="1200"
						height="736"
						fetchpriority="high"
						use:watchImageError={() => {
							if (heroImage) markImageFailed(heroImage);
						}}
					/>
				</picture>
				<div class="bg-tertiary-500 absolute inset-y-0 left-0 w-2" aria-hidden="true"></div>

				{#if heroGroup}
					<a
						href={`/groups/${heroGroup.slug}`}
						class="group bg-surface-950/95 text-surface-50 hover:bg-surface-900 border-surface-800 absolute right-0 bottom-0 left-2 flex items-center justify-between gap-4 border-t-2 px-5 py-3.5 transition hover:no-underline"
					>
						<span class="min-w-0">
							<span
								class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.22em] uppercase"
							>
								Featured community
							</span>
							<span class="block truncate text-sm font-black sm:text-base">{heroGroup.name}</span>
							<span class="text-surface-300 block truncate text-xs">{groupPlace(heroGroup)}</span>
						</span>
						<IconArrowUpRight
							class="text-primary-500 h-5 w-5 shrink-0 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
						/>
					</a>
				{/if}
			</div>
		</div>
	</section>

	<!-- DIRECTORY FILTERS (compact dark toolbar) -->
	<section
		class="bg-surface-900 text-surface-50 border-surface-800 border-b-2 px-4 py-2.5 [color-scheme:dark] sm:px-10 sm:py-5 lg:px-14 lg:py-6"
		aria-label="Directory filters"
	>
		<div
			class="grid grid-cols-1 gap-2.5 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_auto] lg:gap-x-3 lg:gap-y-5"
		>
			<div
				class="bg-surface-950 border-surface-500 focus-within:border-primary-500 flex min-h-11 border-2"
			>
				<input
					type="text"
					class="text-surface-50 placeholder:text-surface-400 focus-visible:outline-primary-500 min-w-0 flex-1 border-0 bg-transparent px-4 py-2.5 text-base font-medium focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] sm:text-sm pointer-coarse:min-h-11"
					aria-label="Search groups"
					bind:this={searchInputEl}
					bind:value={q}
					placeholder="Search by group name, city, or description…"
					oninput={handleSearchInput}
					onkeydown={(event) => {
						if (event.key === 'Enter') {
							event.preventDefault();
							flushSearch();
						}
					}}
				/>
				{#if q}
					<button
						type="button"
						class="text-surface-300 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center transition"
						onclick={clearSearch}
						aria-label="Clear search"
					>
						<IconX class="h-4 w-4" />
					</button>
				{/if}
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-primary-400 flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center px-4 transition"
					onclick={handleSearchButtonClick}
					aria-label="Run group search"
					title="Run group search"
				>
					<IconSearch class="h-4 w-4" />
				</button>
			</div>

			<!-- Mobile Filters disclosure trigger (< lg) -->
			<div class="flex flex-wrap items-center justify-between gap-2 lg:hidden">
				<button
					type="button"
					class="bg-surface-950 border-surface-500 text-surface-50 hover:border-primary-500 inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 border-2 px-3 py-2 text-xs font-black tracking-[0.14em] uppercase transition"
					aria-expanded={mobileFiltersOpen}
					aria-controls="groups-filter-accordion"
					onclick={() => (mobileFiltersOpen = !mobileFiltersOpen)}
				>
					<IconSlidersHorizontal class="text-primary-500 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
					<span>Filters</span>
					{#if secondaryFilterCount > 0}
						<span
							class="bg-tertiary-500 text-surface-950 inline-flex h-5 min-w-5 items-center justify-center px-1.5 text-[11px] font-black tabular-nums"
						>
							{secondaryFilterCount}
						</span>
					{/if}
					<IconChevronDown
						class="text-surface-300 h-3.5 w-3.5 shrink-0 transition-transform {mobileFiltersOpen
							? 'rotate-180'
							: ''}"
						aria-hidden="true"
					/>
				</button>

				<span class="text-surface-300 text-xs font-bold tracking-[0.14em] uppercase tabular-nums">
					{totalGroupsCount}
					{totalGroupsCount === 1 ? 'group' : 'groups'}
				</span>
			</div>

			<!-- Secondary filter controls: inline accordion below lg, always open at lg+ -->
			<div
				id="groups-filter-accordion"
				class="{mobileFiltersOpen
					? 'border-surface-800 order-last flex flex-col gap-3 border-t pt-3'
					: 'hidden'} lg:contents"
			>
				<div class="grid grid-cols-2 gap-3 lg:col-start-2 lg:row-start-1">
					<select
						class="bg-surface-950 text-surface-50 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-w-0 border-2 bg-[length:1.125rem_1.125rem] bg-[position:right_0.25rem_center] py-2.5 pr-6 pl-2 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:bg-[length:1.5em_1.5em] sm:bg-[position:right_0.5rem_center] sm:pr-8 sm:pl-3 sm:text-xs pointer-coarse:min-h-11"
						aria-label="Country"
						bind:value={country}
						onchange={handleCountryChange}
					>
						<option value="">Any Country</option>
						<option value="US">United States</option>
						<option value="CA">Canada</option>
						<option value="MX">Mexico</option>
						<option value="GB">United Kingdom</option>
						<option value="AU">Australia</option>
						<option value="NZ">New Zealand</option>
						{#if country && !['US', 'CA', 'MX', 'GB', 'AU', 'NZ', 'OTHER'].includes(country)}
							<option value={country}>{country}</option>
						{/if}
						<option value="OTHER">Other</option>
					</select>

					{#if hasStateList}
						<select
							class="bg-surface-950 text-surface-50 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-w-0 border-2 bg-[length:1.125rem_1.125rem] bg-[position:right_0.25rem_center] py-2.5 pr-6 pl-2 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:bg-[length:1.5em_1.5em] sm:bg-[position:right_0.5rem_center] sm:pr-8 sm:pl-3 sm:text-xs pointer-coarse:min-h-11"
							aria-label="State or region"
							bind:value={state_region}
							onchange={handleRegionSelectChange}
						>
							<option value="">Any Region</option>
							{#each DIRECTORY_STATES_BY_COUNTRY[country] as st (st)}
								<option value={st}>{st}</option>
							{/each}
							{#if state_region && !DIRECTORY_STATES_BY_COUNTRY[country].includes(state_region)}
								<option value={state_region}>{state_region}</option>
							{/if}
						</select>
					{:else}
						<input
							type="text"
							class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-w-0 border-2 px-3 py-2.5 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-xs pointer-coarse:min-h-11"
							aria-label="State or region"
							bind:this={stateRegionInputEl}
							bind:value={state_region}
							oninput={() => scheduleApply()}
							onkeydown={(event) => {
								if (event.key === 'Enter') {
									event.preventDefault();
									flushSearch();
								}
							}}
							placeholder="State/Region"
						/>
					{/if}
				</div>

				{#if showSortControls}
					<div
						class="border-surface-800 bg-surface-950 flex flex-wrap items-center justify-between gap-3 border-2 px-4 py-2.5 lg:col-span-3"
						role="group"
						aria-label="Directory sort order"
					>
						<span
							class="text-surface-300 flex items-center gap-2 text-xs font-bold tracking-[0.18em] uppercase"
						>
							<IconMapPin class="text-primary-500 h-3.5 w-3.5 shrink-0" />
							{#if data.proximityActive}
								Sorted near {data.proximityLabel || 'you'}
							{:else}
								Sorted alphabetically (A–Z)
							{/if}
						</span>

						<div class="flex flex-wrap items-center gap-2">
							<button
								type="button"
								aria-pressed={Boolean(data.proximityActive)}
								class="inline-flex cursor-pointer items-center justify-center px-3 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {data.proximityActive
									? 'bg-primary-500 text-surface-950 border-primary-500 border-2'
									: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2'}"
								onclick={() => setSortMode('proximity')}
							>
								{data.proximityLabel ? `Near ${data.proximityLabel}` : 'Near you'}
							</button>
							<button
								type="button"
								aria-pressed={!data.proximityActive}
								class="inline-flex cursor-pointer items-center justify-center px-3 py-1.5 text-xs font-black tracking-[0.14em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {!data.proximityActive
									? 'bg-primary-500 text-surface-950 border-primary-500 border-2'
									: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2'}"
								onclick={() => setSortMode('name')}
							>
								A–Z
							</button>
						</div>
					</div>
				{/if}

				<div class="flex flex-col gap-3 lg:col-span-3">
					<div class="border-surface-800 flex flex-wrap items-end justify-between gap-3 border-b-2">
						<div class="flex min-w-0 flex-1 items-center gap-3">
							<span
								class="text-surface-400 hidden shrink-0 items-center gap-1.5 pb-2.5 text-xs font-bold tracking-[0.18em] uppercase sm:inline-flex"
							>
								<IconSlidersHorizontal class="h-3.5 w-3.5" />
								Filter:
							</span>
							<RovingTabList
								ariaLabel="Category filter facets"
								value={activeFacetTab}
								values={facetTabValues}
								onSelect={(nextValue) => {
									activeFacetTab = /** @type {'type' | 'disciplines' | 'audience' | 'skills'} */ (
										nextValue
									);
								}}
								class="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto sm:gap-1"
							>
								{#each facetTabs as tab (tab.key)}
									{@const isTabActive = currentFacetTab?.key === tab.key}
									{@const isTabEmpty =
										tab.visibleOptions.length === 0 && tab.selectedIds.length === 0}
									<RovingTab
										id={tab.tabId}
										panelId={tab.panelId}
										value={tab.key}
										disabled={isTabEmpty}
										class="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 border-b-4 px-2 py-2.5 text-[11px] font-black tracking-[0.08em] uppercase transition sm:gap-2 sm:px-3.5 sm:text-xs sm:tracking-[0.18em] pointer-coarse:min-h-11 pointer-coarse:min-w-11 {isTabActive
											? 'border-primary-500 text-primary-500 bg-surface-950'
											: 'text-surface-300 hover:text-surface-50 hover:bg-surface-950/60 border-transparent disabled:cursor-not-allowed disabled:opacity-40'}"
									>
										<span>{tab.label}</span>
										{#if tab.selectedIds.length > 0}
											<span
												class="bg-tertiary-500 text-surface-950 inline-flex h-5 min-w-5 items-center justify-center px-1.5 text-[11px] font-black tabular-nums"
											>
												{tab.selectedIds.length}
											</span>
										{/if}
									</RovingTab>
								{/each}
							</RovingTabList>
						</div>
					</div>

					{#if currentFacetTab}
						<div
							id={currentFacetTab.panelId}
							role="tabpanel"
							aria-labelledby={currentFacetTab.tabId}
							class="flex flex-wrap items-center gap-1.5 pt-1"
						>
							<button
								type="button"
								aria-pressed={currentFacetTab.selectedIds.length === 0}
								class="{filterChipClass(
									currentFacetTab.selectedIds.length === 0
								)} border-surface-700 border"
								onclick={() => clearFacetSelections(currentFacetTab.key)}
							>
								{currentFacetTab.allLabel}
							</button>
							{#each currentFacetTab.visibleOptions as option (option.id)}
								{@const isChipSelected = currentFacetTab.selectedIds.includes(option.id)}
								<button
									type="button"
									aria-pressed={isChipSelected}
									class="{filterChipClass(isChipSelected)} border-surface-700 border"
									onclick={() => toggleFacetOption(currentFacetTab.key, option.id)}
								>
									{option.name}
								</button>
							{/each}
						</div>
					{/if}

					{#if activeCategoryChips.length > 0}
						<div
							bind:this={activeCategoryChipsEl}
							class="border-surface-800 flex flex-wrap items-center gap-1.5 border-t pt-3"
							role="group"
							aria-label="Active category filters"
						>
							<span class="text-surface-400 mr-1 text-[11px] font-bold tracking-[0.18em] uppercase">
								Active:
							</span>
							{#each activeCategoryChips as chip, chipIndex (chip.uid)}
								<button
									type="button"
									aria-pressed="true"
									class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1 text-xs font-black tracking-[0.12em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									onclick={() => removeActiveCategoryChip(chip.tabKey, chip.id, chipIndex)}
								>
									<span>{chip.facetLabel}: {chip.name}</span>
									<IconX class="h-3.5 w-3.5 shrink-0" />
								</button>
							{/each}
						</div>
					{/if}
				</div>
			</div>

			{#if hasClearableScope}
				<button
					type="button"
					class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 px-4 py-2.5 text-xs font-black tracking-wide uppercase transition lg:col-start-3 lg:row-start-1"
					onclick={clearAll}
					in:fade={{ duration: 120 }}
				>
					{activeFilterCount > 0 ? `Clear (${activeFilterCount})` : 'Clear local sort'}
				</button>
			{/if}
		</div>
	</section>

	<!-- RESULTS + MAP -->
	<section
		id="group-list"
		class="bg-surface-950 text-surface-50 scroll-mt-[var(--app-header-height)] px-4 py-3 sm:px-10 sm:py-6 lg:px-14 lg:py-10"
		aria-labelledby="listings-heading"
	>
		{#if data.error}
			<div role="alert" class="bg-tertiary-500 text-surface-950 mb-8 px-5 py-4">
				<p class="m-0 text-sm font-black uppercase">{data.error}</p>
			</div>
		{/if}

		<h2 id="listings-heading" class="sr-only">Group listings</h2>

		<!-- Results toolbar -->
		<div class="mb-3 flex flex-wrap items-center justify-between gap-2 sm:mb-6 sm:gap-4">
			<div>
				{#if hasAppliedFilters}
					<p
						class="text-surface-400 m-0 text-xs font-bold tracking-[0.15em] uppercase tabular-nums"
					>
						{data.totalGroups ?? 0}
						{data.totalGroups === 1 ? 'group' : 'groups'}
					</p>
				{/if}
				<LiveStatusRegion
					message={groupsStatusMessage}
					announceKey={groupsFilterKey}
					busy={navigating.to !== null}
				/>
			</div>

			<div class="ml-auto flex items-center gap-2">
				<button
					type="button"
					aria-pressed={showMap}
					class="inline-flex min-h-9 cursor-pointer items-center gap-2 px-4 py-2 text-xs font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 {showMap
						? 'bg-primary-500 text-surface-950'
						: 'border-surface-700 text-surface-200 hover:border-primary-500 hover:text-primary-500 border-2'}"
					onclick={toggleMapView}
				>
					<IconMapPin class="h-4 w-4" />
					{showMap ? 'Hide Map' : 'Show Map'}
				</button>
				{#if showMap}
					<button
						type="button"
						aria-haspopup="dialog"
						class="border-primary-500 text-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-9 cursor-pointer items-center gap-2 border-2 px-4 py-2 text-xs font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11"
						onclick={() => (showMapLightbox = true)}
					>
						<IconMaximize2 class="h-4 w-4" />
						Expand Map
					</button>
				{/if}
			</div>
		</div>

		<!-- Map -->
		{#if showMap}
			<div class="mb-8">
				<DirectoryMapExplorer
					regionLabel="Cycling group locations map"
					items={groupMapItems}
					itemNounSingular="group"
					itemNounPlural="groups"
					cluster
					expandable
					bind:expanded={showMapLightbox}
					expandedTitle="Expanded cycling group locations map"
					shellClass="border-surface-700 border-2"
					canvasClass="h-[380px] w-full"
				/>
			</div>
		{/if}

		<!-- Groups grid -->
		<div bind:this={groupCardsEl} class="scroll-mt-[var(--app-header-height)]">
			{#if !data.groups?.length}
				<!-- Empty state -->
				<div class="border-surface-800 flex flex-col gap-6 border-t-2 pt-10">
					<div class="bg-tertiary-500 text-surface-950 flex h-16 w-16 items-center justify-center">
						<IconUsers class="h-8 w-8" />
					</div>
					<div class="flex max-w-xl flex-col gap-3">
						<h3 class="text-surface-50! m-0 text-3xl font-black uppercase italic">
							No groups match that filter yet
						</h3>
						<p class="text-surface-300 m-0 text-lg leading-relaxed">
							Try a broader search, clear some filters, or be the first to start a group in this
							area!
						</p>
					</div>
					<div class="flex flex-wrap gap-3">
						{#if activeFilterCount > 0}
							<button
								type="button"
								class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 cursor-pointer border-2 px-6 py-3 font-black uppercase transition"
								onclick={clearAll}
							>
								Clear filters
							</button>
						{/if}
						<a
							class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex items-center gap-2 px-6 py-3 font-black uppercase hover:no-underline"
							href="/groups/new"
						>
							<IconPlus class="h-4 w-4" />
							Create group
						</a>
					</div>
				</div>
			{:else}
				<div class="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3">
					{#each data.groups as g, index (g.id)}
						{@const distinctCoverSource = resolveDistinctGroupCoverUrl(g)}
						{@const coverUrl = distinctCoverSource
							? optimizedImageUrl(distinctCoverSource, {
									width: 768,
									height: 576,
									quality: 64
								})
							: ''}
						{@const logoUrl = g.logo_url
							? optimizedImageUrl(g.logo_url, {
									width: 96,
									height: 96,
									quality: 64
								})
							: ''}
						<a
							href={`/groups/${g.slug}`}
							class="group border-surface-800 bg-surface-900/90 text-surface-50 hover:bg-surface-900 hover:border-primary-500 flex flex-col justify-between border-2 transition hover:no-underline"
						>
							<div>
								<!-- Cover image area -->
								<div
									class="bg-surface-800 border-surface-800 relative aspect-[16/9] w-full overflow-hidden border-b-2"
								>
									{#if coverUrl && !failedImageUrls[coverUrl]}
										<img
											src={coverUrl}
											alt="{g.name} cover"
											loading={index === 0 ? 'eager' : 'lazy'}
											fetchpriority={index === 0 ? 'high' : undefined}
											class="absolute inset-0 h-full w-full object-cover"
											width="768"
											height="576"
											decoding="async"
											use:watchImageError={() => markImageFailed(coverUrl)}
										/>
									{:else}
										<div
											class="bg-secondary-500 relative flex h-full w-full items-center justify-center overflow-hidden"
										>
											<div
												class="text-tertiary-500 absolute inset-y-0 left-0 w-2.5 bg-[repeating-linear-gradient(180deg,currentColor_0_2px,transparent_2px_10px)]"
												aria-hidden="true"
											></div>
											<span
												class="text-primary-500 text-5xl leading-none font-black tracking-tight italic select-none"
												aria-hidden="true"
											>
												3FT
											</span>
										</div>
									{/if}

									<!-- Top-left index numeral -->
									<span
										class="bg-surface-950/90 text-tertiary-400 absolute top-2 left-3.5 px-2 py-0.5 text-xs font-black italic tabular-nums"
									>
										{String((page - 1) * limit + index + 1).padStart(2, '0')}
									</span>

									<!-- Top-right: group type tags -->
									{#if (data.group_types_map?.[g.id] || []).length}
										<div
											class="absolute top-0 right-0 flex max-w-[75%] flex-wrap justify-end gap-1 p-2"
										>
											{#each (data.group_types_map[g.id] || []).slice(0, 2) as t (t)}
												<span
													class="bg-primary-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.14em] uppercase"
												>
													{t}
												</span>
											{/each}
										</div>
									{/if}
								</div>

								<!-- Identity & copy -->
								<div class="flex items-start gap-4 p-5">
									<div
										class="bg-surface-50 text-surface-950 flex h-12 w-12 shrink-0 items-center justify-center p-1"
									>
										{#if logoUrl && !failedImageUrls[logoUrl]}
											<img
												src={logoUrl}
												alt="{g.name} logo"
												loading="lazy"
												class="h-full w-full object-contain"
												width="96"
												height="96"
												decoding="async"
												use:watchImageError={() => markImageFailed(logoUrl)}
											/>
										{:else}
											<IconUsers class="h-5 w-5" />
										{/if}
									</div>

									<div class="min-w-0 flex-1">
										<h3
											class="text-surface-50! group-hover:text-primary-500! m-0 line-clamp-2 text-lg leading-tight font-black uppercase transition"
										>
											{g.name}
										</h3>
										<p
											class="text-surface-400 m-0 mt-1 flex items-center gap-1 truncate text-xs font-bold tracking-[0.12em] uppercase"
										>
											<IconMapPin class="h-3.5 w-3.5 shrink-0" />
											{#if data.proximityActive && Number.isFinite(g.distance_miles)}
												<span class="text-primary-500">{Math.round(g.distance_miles)} mi</span>
												·
											{/if}
											{#if g.city}{g.city},{/if}
											{g.state_region}
											{#if g.state_region && g.country}
												·
											{/if}
											{g.country}
										</p>
										{#if g.tagline}
											<p class="text-surface-300 m-0 mt-2 line-clamp-2 text-sm leading-snug">
												{g.tagline}
											</p>
										{/if}
									</div>
								</div>
							</div>

							<div
								class="border-surface-800 text-surface-300 group-hover:text-primary-500 flex items-center justify-between border-t px-5 py-3 text-xs font-black tracking-[0.18em] uppercase transition"
							>
								<span>Open group</span>
								<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
							</div>
						</a>
					{/each}
				</div>
			{/if}
		</div>

		<!-- Pagination Controls -->
		{#if data.totalGroups > limit}
			{@const rangeStart = data.groups?.length ? (page - 1) * limit + 1 : 0}
			{@const rangeEnd = data.groups?.length
				? Math.min(rangeStart + data.groups.length - 1, data.totalGroups)
				: 0}
			<nav
				bind:this={groupPaginationNavEl}
				class="border-surface-800 mt-12 flex flex-col items-center justify-between gap-4 border-t-2 pt-6 sm:flex-row"
				aria-label="Group pages"
			>
				<p class="text-surface-300 m-0 text-sm font-bold uppercase tabular-nums">
					Showing {rangeStart ? `${rangeStart}–${rangeEnd}` : '0'} of {new Intl.NumberFormat().format(
						data.totalGroups
					)}
				</p>
				<div class="border-surface-50 flex max-w-full items-stretch border-[3px]">
					<button
						type="button"
						class="bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 cursor-pointer px-2.5 py-2.5 text-xs font-black tracking-[0.1em] whitespace-nowrap uppercase transition aria-disabled:cursor-not-allowed aria-disabled:opacity-40 sm:px-5 sm:tracking-[0.16em] pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						aria-disabled={page <= 1 || navigating.to !== null}
						onclick={() => setPage(page - 1)}
					>
						Previous
					</button>
					<span
						class="border-surface-50 bg-surface-900 text-primary-500 inline-flex items-center justify-center gap-1.5 border-x-[3px] px-2.5 py-2.5 text-xs font-black tracking-[0.1em] whitespace-nowrap uppercase tabular-nums sm:px-5 sm:tracking-[0.16em] pointer-coarse:min-h-11"
						aria-current="page"
					>
						{#if navigating.to !== null}
							<IconLoader2
								class="text-primary-500 h-4 w-4 shrink-0 motion-safe:animate-spin"
								aria-hidden="true"
							/>
						{/if}
						Page {page} of {totalPages}
					</span>
					<button
						type="button"
						class="bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 cursor-pointer px-2.5 py-2.5 text-xs font-black tracking-[0.1em] whitespace-nowrap uppercase transition aria-disabled:cursor-not-allowed aria-disabled:opacity-40 sm:px-5 sm:tracking-[0.16em] pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						aria-disabled={page >= totalPages || navigating.to !== null}
						onclick={() => setPage(page + 1)}
					>
						Next
					</button>
				</div>
			</nav>
		{/if}
	</section>
</div>
