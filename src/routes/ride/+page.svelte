<script>
	import CalendarDayOverflow from '#lib/components/calendar/CalendarDayOverflow.svelte';
	import DirectoryMapExplorer from '#lib/components/map/DirectoryMapExplorer.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import {
		buildMonthGrid,
		formatEventTime,
		formatRideSchedule,
		getTimezoneBadge,
		getViewerTimezone,
		parseCalendarDate,
		toCivilDateKey,
		toEventDateKey
	} from '#lib/calendar/monthGrid';
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { navigating, page as appPage } from '$app/state';
	import { DIRECTORY_STATES_BY_COUNTRY } from '#lib/geo/usStates';
	import { isValidLatLng } from '#lib/map/leaflet';
	import { watchImageError } from '#lib/media/optimized';
	import { LAZY_IMAGE_PLACEHOLDER } from '#lib/media/lazyImage';
	import { classifyExternalRideUrl, normalizeExternalRideUrl } from '#lib/rides/externalLinks';
	import { DEFAULT_RIDE_IMAGE_URL, getCustomRideImage, hasCustomRideImage } from '#lib/rides/media';
	import { formatRideCardLocation } from '#lib/rides/widgetConfig';
	import {
		applyRideUrlState,
		createDirectoryUrlSyncController,
		formatMonthParam,
		isFocusInsideContainer,
		parseMonthParam,
		parseRideUrlState,
		resolveSyncedInputValue
	} from '#lib/url/directoryUrlState';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconLoader2 from '@lucide/svelte/icons/loader-circle';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconSlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import IconX from '@lucide/svelte/icons/x';
	import { onDestroy, onMount, tick } from 'svelte';
	import { slide } from 'svelte/transition';

	let { data } = $props();

	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	/**
	 * @param {string} url
	 */
	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	const CANONICAL_DIFFICULTY_FALLBACK = [
		'Beginner',
		'Casual',
		'Challenging',
		'Expert',
		'Uncategorized'
	];

	const difficultyOptions = $derived(
		Array.isArray(data?.difficultyOptions) ? data.difficultyOptions : CANONICAL_DIFFICULTY_FALLBACK
	);

	function startOfMonth(date) {
		return new Date(date.getFullYear(), date.getMonth(), 1);
	}

	function resolveDefaultMonthDate() {
		return parseMonthParam(data?.defaultMonth) ?? startOfMonth(new Date());
	}

	function resolveInitialState() {
		const serverFilters = data?.filters ?? {};
		const options = Array.from(
			new Set([
				...(Array.isArray(data?.difficultyOptions) ? data.difficultyOptions : []),
				...CANONICAL_DIFFICULTY_FALLBACK
			])
		);
		const parsed = parseRideUrlState(appPage.url.searchParams, { difficultyOptions: options });
		const defaultMonth = resolveDefaultMonthDate();
		const activeMonthDate = parsed.monthDate ?? parseMonthParam(data?.activeMonth) ?? defaultMonth;
		return {
			q: serverFilters.q ?? parsed.q ?? '',
			difficulty: serverFilters.difficulty ?? parsed.difficulty ?? 'all',
			needsHost: Boolean(serverFilters.needsHost ?? parsed.needsHost),
			host_group_id: serverFilters.host_group_id ?? parsed.host_group_id ?? '',
			country: serverFilters.country ?? parsed.country ?? '',
			state_region: serverFilters.state_region ?? parsed.state_region ?? '',
			city: serverFilters.city ?? parsed.city ?? '',
			sort: serverFilters.sort ?? parsed.sort ?? '',
			view: serverFilters.view ?? parsed.view ?? 'list',
			page: serverFilters.page ?? parsed.page ?? 1,
			monthDate: activeMonthDate,
			monthTouched: Boolean(parsed.monthDate)
		};
	}

	const initial = resolveInitialState();

	let search = $state(initial.q);
	let selectedDifficulty = $state(initial.difficulty);
	let needsHost = $state(initial.needsHost);
	let hostGroupId = $state(initial.host_group_id);
	let country = $state(initial.country);
	let stateRegion = $state(initial.state_region);
	let city = $state(initial.city);
	let sort = $state(initial.sort);
	let view = $state(initial.view);
	let currentPage = $state(initial.page);
	let calendarReference = $state(initial.monthDate);
	let calendarMonthTouched = $state(initial.monthTouched);
	let viewerTimezone = $state('UTC');

	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let stateRegionInputEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let cityInputEl = $state(null);
	/** @type {HTMLElement | null} */
	let rideListEl = $state(null);
	/** @type {HTMLElement | null} */
	let ridePaginationNavEl = $state(null);
	let scrollToCardsAfterNav = $state(false);
	let scrollNavigationToken = 0;
	let mobileFiltersOpen = $state(false);

	const urlSync = createDirectoryUrlSyncController({ goto });
	const hasStateList = $derived(Boolean(DIRECTORY_STATES_BY_COUNTRY[country]?.length));

	const rides = $derived(Array.isArray(data?.rides) ? data.rides : []);
	const calendarEvents = $derived(Array.isArray(data?.calendarEvents) ? data.calendarEvents : []);
	const mapPoints = $derived(Array.isArray(data?.mapPoints) ? data.mapPoints : []);
	const ridesPerPage = $derived(data?.filters?.limit || 24);
	const totalRides = $derived(
		typeof data?.totalRides === 'number' && Number.isFinite(data.totalRides)
			? data.totalRides
			: rides.length
	);
	const browsableRides = $derived(
		typeof data?.browsableRides === 'number' && Number.isFinite(data.browsableRides)
			? data.browsableRides
			: totalRides
	);
	const resultsTruncated = $derived(Boolean(data?.resultsTruncated));
	const totalRidesIsLowerBound = $derived(Boolean(data?.totalRidesIsLowerBound));
	const safetyCeiling = $derived(
		typeof data?.safetyCeiling === 'number' && Number.isFinite(data.safetyCeiling)
			? data.safetyCeiling
			: 2000
	);
	const totalPages = $derived(Math.max(1, Math.ceil(browsableRides / ridesPerPage)));
	const defaultCalendarMonth = $derived(resolveDefaultMonthDate());

	const activeHostGroup = $derived.by(() => {
		if (!hostGroupId) return null;
		if (data?.activeHostGroup && String(data.activeHostGroup.id) === String(hostGroupId)) {
			return data.activeHostGroup;
		}
		const fromRide = rides.find((r) => String(r?.group?.id) === String(hostGroupId))?.group;
		if (fromRide) return fromRide;
		return { id: hostGroupId, name: 'Selected club', slug: null };
	});

	const heroRide = $derived(
		data?.featuredRide && hasCustomRideImage(data.featuredRide) ? data.featuredRide : null
	);
	const rawHeroImage = $derived(
		heroRide ? getCustomRideImage(heroRide, { width: 1200, height: 736, quality: 68 }) : ''
	);
	const heroImageUrl = $derived(
		rawHeroImage ? (failedImageUrls[rawHeroImage] ? DEFAULT_RIDE_IMAGE_URL : rawHeroImage) : ''
	);

	const hasExplicitFilters = $derived(
		Boolean(
			search.trim() ||
			selectedDifficulty !== 'all' ||
			needsHost ||
			hostGroupId.trim() ||
			country.trim() ||
			stateRegion.trim() ||
			city.trim()
		)
	);
	const secondaryFilterCount = $derived(
		(selectedDifficulty !== 'all' ? 1 : 0) +
			(needsHost ? 1 : 0) +
			(hostGroupId.trim() ? 1 : 0) +
			(country.trim() ? 1 : 0) +
			(stateRegion.trim() ? 1 : 0) +
			(city.trim() ? 1 : 0)
	);
	const hasClearableScope = $derived(hasExplicitFilters || Boolean(data?.proximityActive));
	const showScopeControls = $derived(
		Boolean(
			data?.visitorHasLocalScope ||
			data?.proximityActive ||
			data?.proximityFallback ||
			sort === 'name' ||
			appPage.url.searchParams.has('sort')
		)
	);

	const toolbarCountText = $derived.by(() => {
		if (resultsTruncated && totalRidesIsLowerBound) {
			if (totalRides === 0) {
				return `0+ upcoming rides · first ${formatStatNumber(safetyCeiling)} scanned`;
			}
			return `${formatStatNumber(totalRides)}+ upcoming rides`;
		}
		if (resultsTruncated && totalRides > browsableRides) {
			return `${formatStatNumber(totalRides)} upcoming rides · first ${formatStatNumber(browsableRides)} shown`;
		}
		return `${formatStatNumber(totalRides)} upcoming ride${totalRides === 1 ? '' : 's'}`;
	});

	const rideFilterKey = $derived(
		`${appPage.url.search}|${totalRides}|${browsableRides}|${resultsTruncated}|${view}`
	);
	const rideStatusMessage = $derived.by(() => {
		if (browsableRides === 0) {
			return resultsTruncated
				? `0 matching rides found in the first ${formatStatNumber(safetyCeiling)} scanned entries.`
				: '0 matching rides. No rides match that filter yet.';
		}
		const summaryLabel =
			resultsTruncated && totalRidesIsLowerBound
				? `${formatStatNumber(totalRides)}+ matching rides`
				: resultsTruncated && totalRides > browsableRides
					? `${formatStatNumber(totalRides)} matching rides, first ${formatStatNumber(browsableRides)} shown`
					: `${formatStatNumber(totalRides)} matching ${totalRides === 1 ? 'ride' : 'rides'}`;
		if (view === 'list' && totalPages > 1) {
			const startIdx = (currentPage - 1) * ridesPerPage + 1;
			const endIdx = Math.min(startIdx + Math.max(rides.length - 1, 0), browsableRides);
			return `${summaryLabel}. Showing ${startIdx} to ${endIdx}, page ${currentPage} of ${totalPages}.`;
		}
		return summaryLabel;
	});

	const datedCalendarEvents = $derived(
		calendarEvents
			.map((event) => {
				const start = parseCalendarDate(event?.nextOccurrenceStart);
				const dateKey = start ? toEventDateKey(start, event?.timezone) : '';
				return start && dateKey
					? { ...event, _calendarStart: start, _calendarDateKey: dateKey }
					: null;
			})
			.filter((entry) => entry !== null)
	);

	const eventsByDate = $derived(
		datedCalendarEvents.reduce((acc, event) => {
			const key = event._calendarDateKey;
			if (!key) return acc;
			(acc[key] ??= []).push(event);
			return acc;
		}, /** @type {Record<string, any[]>} */ ({}))
	);

	const calendarMatrix = $derived(buildMonthGrid(calendarReference, eventsByDate, toCivilDateKey));
	const calendarDayFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'full' });
	const calendarHeaderText = $derived.by(() =>
		new Intl.DateTimeFormat('en-US', {
			month: 'long',
			year: 'numeric'
		}).format(calendarReference)
	);

	const mobileMonthDays = $derived(
		calendarMatrix.flat().filter((day) => day.inMonth && day.items.length > 0)
	);

	const rideMapItems = $derived(
		mapPoints
			.filter((point) => isValidLatLng(point?.startLatitude, point?.startLongitude))
			.map((point) => {
				const tzBadge = rideTimezoneBadge(point);
				return {
					id: point.id ?? point.slug,
					lat: Number(point.startLatitude),
					lng: Number(point.startLongitude),
					title: point.title || 'Community ride',
					subtitle: [formatNext(point), tzBadge].filter(Boolean).join(' '),
					meta: [
						point.locationLabel || point.startLocationName,
						point.groupName ? `Hosted by ${point.groupName}` : ''
					]
						.filter(Boolean)
						.join(' · '),
					badge: point.badge && point.badge.toLowerCase() !== 'uncategorized' ? point.badge : '',
					href: `/ride/${point.slug}`,
					ctaLabel: 'View ride'
				};
			})
	);

	/**
	 * @param {{ forceInputs?: boolean }} [options]
	 */
	function syncStateFromServer({ forceInputs = false } = {}) {
		const next = resolveInitialState();
		search = resolveSyncedInputValue(search, next.q, searchInputEl, forceInputs);
		selectedDifficulty = next.difficulty;
		needsHost = next.needsHost;
		hostGroupId = next.host_group_id;
		country = next.country;
		stateRegion = resolveSyncedInputValue(
			stateRegion,
			next.state_region,
			stateRegionInputEl,
			forceInputs
		);
		city = resolveSyncedInputValue(city, next.city, cityInputEl, forceInputs);
		sort = next.sort;
		view = next.view;
		currentPage = next.page;
		calendarReference = next.monthDate;
		calendarMonthTouched = next.monthTouched;
	}

	beforeNavigate((navigation) => {
		urlSync.handleBeforeNavigate(navigation, () => {
			scrollNavigationToken += 1;
			scrollToCardsAfterNav = false;
		});
	});

	afterNavigate((navigation) => {
		urlSync.handleAfterNavigate(navigation, () => {
			scrollNavigationToken += 1;
			scrollToCardsAfterNav = false;
			syncStateFromServer({ forceInputs: true });
		});
	});

	$effect(() => {
		void data?.filters;
		void data?.activeMonth;
		void data?.defaultMonth;
		void appPage.url.search;
		if (urlSync.canSyncFromServer()) {
			syncStateFromServer();
		}
	});

	onDestroy(() => {
		urlSync.destroy();
	});

	$effect(() => {
		if (!scrollToCardsAfterNav) return;
		if (navigating.to !== null) return;
		scrollToCardsAfterNav = false;
		if (isFocusInsideContainer(ridePaginationNavEl)) return;
		setTimeout(() => scrollToRideCards(), 10);
	});

	onMount(() => {
		viewerTimezone = getViewerTimezone('UTC') || 'UTC';
	});

	function isNarrowViewport() {
		return (
			typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 1023px)')?.matches)
		);
	}

	function scrollToRideCards() {
		if (!rideListEl || isFocusInsideContainer(ridePaginationNavEl)) return;
		const reduceMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
		rideListEl.scrollIntoView({
			behavior: reduceMotion ? 'instant' : 'smooth',
			block: 'start'
		});
	}

	function scheduleApply() {
		urlSync.scheduleApply(() => applyFilters(true));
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
		scrollToCardsAfterNav = false;
		if (resetPage) currentPage = 1;

		return urlSync.navigate(
			(baseUrl) => {
				const nextView = viewOverride !== undefined ? viewOverride : view;
				let nextSort = '';
				if (sortOverride !== undefined) {
					nextSort = sortOverride;
				} else if (sort === 'name') {
					nextSort = 'name';
				} else if (country.trim() || stateRegion.trim() || city.trim() || hostGroupId.trim()) {
					const explicitUrlSort = (baseUrl.searchParams.get('sort') || '').trim().toLowerCase();
					nextSort =
						explicitUrlSort === 'date' || explicitUrlSort === 'soonest' ? explicitUrlSort : '';
				} else {
					const explicitUrlSort = (baseUrl.searchParams.get('sort') || '').trim().toLowerCase();
					if (explicitUrlSort === 'date' || explicitUrlSort === 'soonest') {
						nextSort = explicitUrlSort;
					}
				}

				return applyRideUrlState(baseUrl, {
					q: search,
					difficulty: selectedDifficulty,
					needsHost,
					host_group_id: hostGroupId,
					country,
					state_region: stateRegion,
					city,
					scope: baseUrl.searchParams.get('scope') ?? '',
					sort: nextSort,
					view: nextView,
					page: currentPage,
					monthDate: calendarReference,
					defaultMonthDate: defaultCalendarMonth,
					monthTouched: calendarMonthTouched
				});
			},
			{
				replace,
				onSettled: () => {
					if (scrollToCards && token === scrollNavigationToken) {
						scrollToCardsAfterNav = true;
					}
				}
			}
		);
	}

	function handleSearchInput() {
		scheduleApply();
	}

	function flushSearchSync() {
		urlSync.cancelPendingApply();
		applyFilters(true);
	}

	function handleSearchButtonClick() {
		urlSync.cancelPendingApply();
		if (!applyFilters(true, { scrollToCards: true })) {
			scrollToCardsAfterNav = true;
		}
	}

	async function focusSearchInput() {
		await tick();
		if (searchInputEl?.isConnected) {
			searchInputEl.focus({ preventScroll: true });
		}
	}

	async function clearSearch() {
		urlSync.cancelPendingApply();
		search = '';
		applyFilters(true);
		await focusSearchInput();
	}

	function handleCountryChange() {
		stateRegion = '';
		urlSync.cancelPendingApply();
		applyFilters(true);
	}

	function handleRegionSelectChange() {
		urlSync.cancelPendingApply();
		applyFilters(true);
	}

	async function clearHostGroup() {
		urlSync.cancelPendingApply();
		hostGroupId = '';
		applyFilters(true);
		await focusSearchInput();
	}

	/**
	 * @param {'proximity' | 'date' | 'name'} nextMode
	 */
	function setScopeMode(nextMode) {
		urlSync.cancelPendingApply();
		if (nextMode === 'proximity') {
			country = '';
			stateRegion = '';
			city = '';
			sort = 'proximity';
			applyFilters(true, { sortOverride: '' });
			return;
		}
		sort = nextMode;
		applyFilters(true, { sortOverride: nextMode });
	}

	async function clearFilters() {
		urlSync.cancelPendingApply();
		const hadLocationOrProximity = Boolean(
			data?.visitorHasLocalScope &&
			(data?.proximityActive || country.trim() || stateRegion.trim() || city.trim())
		);
		search = '';
		selectedDifficulty = 'all';
		needsHost = false;
		hostGroupId = '';
		country = '';
		stateRegion = '';
		city = '';
		currentPage = 1;
		calendarMonthTouched = false;
		calendarReference = defaultCalendarMonth;
		sort = hadLocationOrProximity ? 'date' : '';
		applyFilters(true, { sortOverride: hadLocationOrProximity ? 'date' : '' });
		await focusSearchInput();
	}

	/**
	 * @param {string} difficulty
	 */
	function selectDifficulty(difficulty) {
		urlSync.cancelPendingApply();
		selectedDifficulty = difficulty;
		const scrollToCards = isNarrowViewport();
		if (!applyFilters(true, { scrollToCards }) && scrollToCards) {
			scrollToCardsAfterNav = true;
		}
	}

	function toggleNeedsHost() {
		urlSync.cancelPendingApply();
		needsHost = !needsHost;
		const scrollToCards = isNarrowViewport();
		if (!applyFilters(true, { scrollToCards }) && scrollToCards) {
			scrollToCardsAfterNav = true;
		}
	}

	/**
	 * @param {'list' | 'calendar' | 'map'} nextView
	 */
	function selectView(nextView) {
		urlSync.cancelPendingApply();
		view = nextView;
		applyFilters(false, { viewOverride: nextView });
	}

	/**
	 * @param {number} nextPage
	 */
	function changeRidePage(nextPage) {
		if (!Number.isFinite(nextPage) || navigating.to !== null) return;
		if (nextPage < currentPage && currentPage <= 1) return;
		if (nextPage > currentPage && currentPage >= totalPages) return;
		urlSync.cancelPendingApply();
		const clamped = Math.min(Math.max(Math.trunc(nextPage), 1), totalPages);
		if (clamped === currentPage) {
			const urlPage = parseRideUrlState(new URL(window.location.href).searchParams).page;
			if (urlPage === clamped) return;
		}
		currentPage = clamped;
		applyFilters(false, { replace: false, scrollToCards: true });
	}

	/**
	 * @param {number} offset
	 */
	function changeMonth(offset) {
		urlSync.cancelPendingApply();
		const next = new Date(calendarReference);
		next.setMonth(next.getMonth() + offset);
		calendarReference = startOfMonth(next);
		calendarMonthTouched = true;
		applyFilters(false);
	}

	function resetCalendarToToday() {
		urlSync.cancelPendingApply();
		const todayMonth = startOfMonth(new Date());
		calendarReference = todayMonth;
		calendarMonthTouched = formatMonthParam(todayMonth) !== formatMonthParam(defaultCalendarMonth);
		applyFilters(false);
	}

	/**
	 * @param {any} ride
	 */
	function formatNext(ride) {
		if (!ride?.nextOccurrenceStart) return 'Schedule coming soon';
		return (
			formatRideSchedule(ride.nextOccurrenceStart, ride.nextOccurrenceEnd, ride.timezone) ||
			'Schedule coming soon'
		);
	}

	/**
	 * @param {any} ride
	 */
	function formatRideTime(ride) {
		return formatEventTime(ride?.nextOccurrenceStart, ride?.timezone);
	}

	/**
	 * @param {any} ride
	 */
	function rideTimezoneBadge(ride) {
		return getTimezoneBadge(ride?.nextOccurrenceStart, ride?.timezone, viewerTimezone);
	}

	/**
	 * @param {any} ride
	 */
	function rideCalendarHref(ride) {
		const base = `/ride/${ride.slug}`;
		const occurrenceId = ride?.occurrenceId != null ? String(ride.occurrenceId).trim() : '';
		return occurrenceId ? `${base}?occurrenceId=${encodeURIComponent(occurrenceId)}` : base;
	}

	/**
	 * @param {number} value
	 */
	function formatStatNumber(value) {
		return new Intl.NumberFormat().format(value);
	}

	/**
	 * @param {any} ride
	 */
	function cardImageUrl(ride) {
		const url = getCustomRideImage(ride, {
			width: 768,
			height: 432,
			quality: 64
		});
		if (!url) return '';
		return failedImageUrls[url] ? DEFAULT_RIDE_IMAGE_URL : url;
	}

	/**
	 * @param {any} ride
	 */
	function nonDefaultDifficulties(ride) {
		const seen = new Set();
		return (ride?.difficultyLevels ?? []).filter((level) => {
			const normalized = level?.name ? String(level.name).trim().toLowerCase() : '';
			if (!normalized || normalized === 'uncategorized' || seen.has(normalized)) return false;
			seen.add(normalized);
			return true;
		});
	}

	/**
	 * @param {any} ride
	 */
	function nonDefaultDisciplines(ride) {
		const seen = new Set();
		return (ride?.ridingDisciplines ?? []).filter((disc) => {
			const normalized = disc?.name ? String(disc.name).trim().toLowerCase() : '';
			if (!normalized || normalized === 'uncategorized' || seen.has(normalized)) return false;
			seen.add(normalized);
			return true;
		});
	}

	/**
	 * @param {any} ride
	 */
	function rideMeta(ride) {
		const details = ride?.rideDetails ?? {};
		/** @type {Array<{ iconId: string; label: string }>} */
		const bits = [];
		if (details.estimated_distance_miles) {
			bits.push({ iconId: 'ride-icon-ruler', label: `${details.estimated_distance_miles} mi` });
		}
		if (details.estimated_duration_minutes) {
			bits.push({
				iconId: 'ride-icon-clock',
				label: `${details.estimated_duration_minutes} min`
			});
		}
		if (details.elevation_gain_feet) {
			bits.push({ iconId: 'ride-icon-elevation', label: `${details.elevation_gain_feet} ft gain` });
		}
		return bits;
	}
</script>

<svelte:head>
	<title>Ride · 3 Feet Please</title>
	<meta
		name="description"
		content="Browse community rides, recurring series, and group-hosted events in your city."
	/>
</svelte:head>

<div class="text-surface-50 -m-4 flex flex-col overflow-x-clip">
	<!-- HERO -->
	<section
		class="bg-surface-950 text-surface-50 border-surface-800 grid border-b-2 {heroRide &&
		heroImageUrl
			? 'lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.75fr)]'
			: ''}"
		aria-labelledby="ride-hero-heading"
	>
		<div
			class="border-primary-500 flex flex-col justify-between gap-3 border-l-4 px-4 py-3.5 sm:gap-5 sm:px-10 sm:py-6 lg:gap-6 lg:px-12 lg:py-10"
		>
			<div class="flex flex-col gap-1.5 sm:gap-2.5 lg:gap-3">
				<p
					class="text-primary-500 m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-bold tracking-[0.2em] uppercase sm:gap-x-3 sm:text-xs sm:tracking-[0.22em]"
				>
					<span class="bg-tertiary-500 h-2 w-2 sm:h-2.5 sm:w-2.5" aria-hidden="true"></span>
					<span>Community rides</span>
				</p>

				<h1
					id="ride-hero-heading"
					class="text-surface-50! m-0 text-[1.45rem] leading-[1.04] font-black tracking-[-0.03em] text-balance uppercase italic sm:text-4xl lg:text-5xl lg:leading-[0.94]"
				>
					Find a ride worth <span class="text-primary-500">showing up for.</span>
				</h1>
				<p
					class="text-surface-300 m-0 line-clamp-2 max-w-xl text-xs leading-snug font-medium text-balance sm:line-clamp-none sm:text-base"
				>
					Discover public rides, recurring series, and group-hosted events—then help keep the rides
					your community loves accurate and welcoming.
				</p>
			</div>

			<div
				class="border-surface-800 flex flex-wrap items-center gap-3 pt-1 lg:gap-4 lg:border-t lg:pt-5"
			>
				<a
					href="/ride/new"
					class="group bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center justify-center gap-2 px-4 py-2 text-xs font-black tracking-wide uppercase transition hover:no-underline lg:gap-2.5 lg:px-7 lg:py-4 lg:text-sm"
				>
					<IconPlus class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>Create ride</span>
				</a>
			</div>
		</div>

		{#if heroRide && heroImageUrl}
			{@const heroTzBadge = rideTimezoneBadge(heroRide)}
			<div
				class="bg-surface-900 border-surface-800 relative hidden min-h-[12rem] border-l-2 lg:block lg:min-h-0"
			>
				<!-- The hero is hidden below lg; the source keeps phones from downloading it. -->
				<picture>
					<source media="(min-width: 64rem)" srcset={heroImageUrl.replaceAll(' ', '%20')} />
					<img
						src={LAZY_IMAGE_PLACEHOLDER}
						alt={heroRide.title}
						class="absolute inset-0 h-full w-full object-cover opacity-80"
						width="1200"
						height="736"
						fetchpriority="high"
						use:watchImageError={{
							fallbackSrc: DEFAULT_RIDE_IMAGE_URL,
							onError: () => markImageFailed(rawHeroImage)
						}}
					/>
				</picture>
				<div class="bg-tertiary-500 absolute inset-y-0 left-0 w-2" aria-hidden="true"></div>

				<a
					href={`/ride/${heroRide.slug}`}
					class="group bg-surface-950 text-surface-50 hover:bg-surface-900 border-surface-800 absolute right-0 bottom-0 left-2 flex min-h-11 items-center justify-between gap-4 border-t-2 px-5 py-3.5 transition hover:no-underline"
				>
					<span class="min-w-0">
						<span
							class="text-primary-500 block text-[0.65rem] font-bold tracking-[0.22em] uppercase"
						>
							Next up
						</span>
						<span class="block truncate text-sm font-black sm:text-base">{heroRide.title}</span>
						<span class="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs opacity-85">
							<span class="truncate">{formatNext(heroRide)}</span>
							{#if heroTzBadge}
								<span
									class="border-surface-600 bg-surface-900 text-primary-500 shrink-0 border px-1.5 py-0.5 text-[10px] leading-none font-black tracking-[0.14em] uppercase"
								>
									{heroTzBadge}
								</span>
							{/if}
						</span>
					</span>
					<IconArrowUpRight
						class="text-primary-500 h-5 w-5 shrink-0 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
					/>
				</a>
			</div>
		{/if}
	</section>

	<!-- DISCOVERY TOOLBAR -->
	<section
		class="bg-surface-900 text-surface-50 border-surface-800 border-b-2 px-4 py-2.5 [color-scheme:dark] sm:px-10 sm:py-4 lg:px-12 lg:py-5"
		aria-label="Search and filter rides"
	>
		<div
			class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-2.5 lg:grid-cols-12 lg:gap-4"
		>
			<!-- Keyword search -->
			<div
				class="bg-surface-950 border-surface-500 focus-within:border-primary-500 col-span-2 flex min-h-11 min-w-0 border-2 lg:col-span-12 {hasClearableScope
					? 'xl:col-span-5'
					: 'xl:col-span-6'}"
			>
				<input
					class="text-surface-50 placeholder:text-surface-400 focus-visible:outline-primary-500 min-w-0 flex-1 border-0 bg-transparent px-3.5 py-2.5 text-base font-medium focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] sm:text-sm"
					type="text"
					aria-label="Search rides"
					bind:this={searchInputEl}
					bind:value={search}
					oninput={handleSearchInput}
					onkeydown={(event) => {
						if (event.key === 'Enter') {
							event.preventDefault();
							flushSearchSync();
						}
					}}
					placeholder="Search by title, location, pace, discipline…"
				/>
				{#if search}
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
					class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center px-3.5 transition"
					onclick={handleSearchButtonClick}
					aria-label="Run ride search"
					title="Run ride search"
				>
					<IconSearch class="h-4 w-4" />
				</button>
			</div>

			<!-- Mobile Filters disclosure trigger (< lg) -->
			<div class="flex flex-wrap items-center gap-2 lg:hidden">
				<button
					type="button"
					class="bg-surface-950 border-surface-500 text-surface-50 hover:border-primary-500 inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 border-2 px-2.5 py-2 text-[11px] font-black tracking-[0.12em] uppercase transition"
					aria-expanded={mobileFiltersOpen}
					aria-controls="ride-filter-accordion"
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
			</div>

			<!-- Secondary filter controls: inline accordion below lg, always open at lg+ -->
			<div
				id="ride-filter-accordion"
				class="{mobileFiltersOpen
					? 'border-surface-800 order-last col-span-2 flex flex-col gap-3 border-t pt-3'
					: 'hidden'} lg:contents"
			>
				<div
					class="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:col-span-12 {hasClearableScope
						? 'xl:col-span-5'
						: 'xl:col-span-6'}"
				>
					<select
						class="bg-surface-950 text-surface-50 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 min-w-0 border-2 bg-[length:1.125rem_1.125rem] bg-[position:right_0.35rem_center] py-2 pr-7 pl-2.5 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-xs"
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
							class="bg-surface-950 text-surface-50 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 min-w-0 border-2 bg-[length:1.125rem_1.125rem] bg-[position:right_0.35rem_center] py-2 pr-7 pl-2.5 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-xs"
							aria-label="State or region"
							bind:value={stateRegion}
							onchange={handleRegionSelectChange}
						>
							<option value="">Any Region</option>
							{#each DIRECTORY_STATES_BY_COUNTRY[country] as st (st)}
								<option value={st}>{st}</option>
							{/each}
							{#if stateRegion && !DIRECTORY_STATES_BY_COUNTRY[country].includes(stateRegion)}
								<option value={stateRegion}>{stateRegion}</option>
							{/if}
						</select>
					{:else}
						<input
							type="text"
							class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 min-w-0 border-2 px-3 py-2 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-xs"
							aria-label="State or region"
							bind:this={stateRegionInputEl}
							bind:value={stateRegion}
							oninput={scheduleApply}
							onkeydown={(event) => {
								if (event.key === 'Enter') {
									event.preventDefault();
									flushSearchSync();
								}
							}}
							placeholder="State / Region"
						/>
					{/if}

					<input
						type="text"
						class="bg-surface-950 text-surface-50 placeholder:text-surface-400 border-surface-500 focus:border-primary-500 focus-visible:outline-primary-500 min-h-11 min-w-0 border-2 px-3 py-2 text-base font-bold uppercase focus-visible:outline-2 focus-visible:outline-offset-2 sm:text-xs"
						aria-label="City"
						bind:this={cityInputEl}
						bind:value={city}
						oninput={scheduleApply}
						onkeydown={(event) => {
							if (event.key === 'Enter') {
								event.preventDefault();
								flushSearchSync();
							}
						}}
						placeholder="City"
					/>
				</div>

				<!-- Active club filter bar -->
				{#if activeHostGroup}
					<div
						class="border-secondary-500 bg-surface-950 flex flex-wrap items-center justify-between gap-3 border-t-4 px-4 py-2.5 lg:col-span-12"
						role="group"
						aria-label="Active club filter"
					>
						<div class="flex min-w-0 flex-wrap items-center gap-2 text-xs font-bold uppercase">
							<span class="text-primary-500 tracking-[0.18em]">Riding with</span>
							{#if activeHostGroup.slug}
								<a
									href={`/groups/${encodeURIComponent(activeHostGroup.slug)}`}
									class="text-surface-50 hover:text-primary-500 inline-flex min-h-11 items-center font-black underline decoration-2 underline-offset-4"
								>
									{activeHostGroup.name}
								</a>
							{:else}
								<span class="text-surface-50 font-black">{activeHostGroup.name}</span>
							{/if}
						</div>
						<button
							type="button"
							class="border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1.5 border-2 px-3 py-2 text-xs font-black tracking-[0.14em] uppercase transition"
							onclick={clearHostGroup}
						>
							<IconX class="h-3.5 w-3.5" aria-hidden="true" />
							<span>Remove club<span class="sr-only">: {activeHostGroup.name}</span></span>
						</button>
					</div>
				{/if}

				<!-- Proximity & Sort Scope Controls -->
				{#if showScopeControls}
					<div
						class="border-surface-800 bg-surface-950 flex flex-wrap items-center justify-between gap-3 border-2 px-4 py-2.5 lg:col-span-12"
						role="group"
						aria-label="Directory scope and sort"
					>
						<span
							class="text-surface-300 flex items-center gap-2 text-xs font-bold tracking-[0.16em] uppercase"
						>
							<IconMapPin class="text-primary-500 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
							{#if data?.proximityActive}
								Near {data.proximityLabel || 'you'}
							{:else if data?.proximityFallback}
								No local rides{data?.proximityLabel ? ` near ${data.proximityLabel}` : ''} — showing {country ===
								'US'
									? 'nationwide'
									: 'all rides'}
							{:else if sort === 'name'}
								Sorted alphabetically (A–Z)
							{:else}
								{country === 'US' ? 'Nationwide' : 'All rides'} · Soonest first
							{/if}
						</span>

						<div class="flex flex-wrap items-center gap-2">
							{#if data?.visitorHasLocalScope && !data?.proximityFallback}
								<button
									type="button"
									aria-pressed={Boolean(data?.proximityActive)}
									class="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {data?.proximityActive
										? 'bg-primary-500 text-surface-950 border-primary-500'
										: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500'}"
									onclick={() => setScopeMode('proximity')}
								>
									{data?.proximityLabel ? `Near ${data.proximityLabel}` : 'Nearby'}
								</button>
							{/if}
							<button
								type="button"
								aria-pressed={!data?.proximityActive && sort !== 'name'}
								class="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {!data?.proximityActive &&
								sort !== 'name'
									? 'bg-primary-500 text-surface-950 border-primary-500'
									: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500'}"
								onclick={() => setScopeMode('date')}
							>
								{data?.visitorHasLocalScope
									? country === 'US'
										? 'Nationwide'
										: 'All rides'
									: 'Soonest'}
							</button>
							<button
								type="button"
								aria-pressed={sort === 'name'}
								class="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {sort ===
								'name'
									? 'bg-primary-500 text-surface-950 border-primary-500'
									: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500'}"
								onclick={() => setScopeMode('name')}
							>
								A–Z
							</button>
						</div>
					</div>
				{/if}

				<!-- Canonical Difficulty Chips -->
				<div class="flex flex-wrap gap-2 lg:col-span-7">
					<button
						type="button"
						class="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {selectedDifficulty ===
						'all'
							? 'bg-primary-500 text-surface-950 border-primary-500'
							: 'bg-surface-950 text-surface-200 border-surface-500 hover:border-primary-500 hover:text-primary-500'}"
						aria-pressed={selectedDifficulty === 'all'}
						onclick={() => selectDifficulty('all')}
					>
						All levels
					</button>
					{#each difficultyOptions as option (option)}
						<button
							type="button"
							class="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {selectedDifficulty.toLowerCase() ===
							option.toLowerCase()
								? 'bg-primary-500 text-surface-950 border-primary-500'
								: 'bg-surface-950 text-surface-200 border-surface-500 hover:border-primary-500 hover:text-primary-500'}"
							aria-pressed={selectedDifficulty.toLowerCase() === option.toLowerCase()}
							onclick={() => selectDifficulty(option)}
						>
							{option}
						</button>
					{/each}
					<button
						type="button"
						class="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center border-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] uppercase transition {needsHost
							? 'bg-primary-500 text-surface-950 border-primary-500'
							: 'bg-surface-950 text-surface-200 border-surface-500 hover:border-primary-500 hover:text-primary-500'}"
						aria-pressed={needsHost}
						onclick={toggleNeedsHost}
					>
						Needs Host
					</button>
				</div>
			</div>

			{#if hasClearableScope}
				<button
					type="button"
					class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 col-span-2 inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-black tracking-[0.14em] uppercase transition lg:col-span-12 xl:order-none xl:col-span-2 xl:col-start-11 xl:row-start-1"
					onclick={clearFilters}
				>
					<IconX class="h-3.5 w-3.5" aria-hidden="true" />
					<span>Clear filters</span>
				</button>
			{/if}

			<!-- Single Result Count + View Switcher -->
			<div class="flex min-w-0 flex-wrap items-center justify-end gap-2 lg:col-span-5 lg:gap-3">
				<div class="min-w-0">
					<p
						class="text-surface-300 m-0 text-[11px] font-bold tracking-[0.12em] uppercase tabular-nums sm:text-xs sm:tracking-[0.22em]"
					>
						{toolbarCountText}
					</p>
					<LiveStatusRegion
						message={rideStatusMessage}
						announceKey={rideFilterKey}
						busy={navigating.to !== null}
					/>
				</div>

				<div class="border-surface-500 flex shrink-0 border-2" role="group" aria-label="View mode">
					<button
						type="button"
						class="min-h-11 min-w-11 cursor-pointer px-2.5 py-2 text-[11px] font-black tracking-[0.08em] uppercase transition sm:px-4 sm:text-xs sm:tracking-[0.16em] {view ===
						'list'
							? 'bg-primary-500 text-surface-950'
							: 'bg-surface-950 text-surface-50 hover:bg-surface-800'}"
						aria-pressed={view === 'list'}
						onclick={() => selectView('list')}
					>
						List
					</button>
					<button
						type="button"
						class="border-surface-500 min-h-11 min-w-11 cursor-pointer border-l-2 px-2.5 py-2 text-[11px] font-black tracking-[0.08em] uppercase transition sm:px-4 sm:text-xs sm:tracking-[0.16em] {view ===
						'calendar'
							? 'bg-primary-500 text-surface-950'
							: 'bg-surface-950 text-surface-50 hover:bg-surface-800'}"
						aria-pressed={view === 'calendar'}
						onclick={() => selectView('calendar')}
					>
						Calendar
					</button>
					<button
						type="button"
						class="border-surface-500 min-h-11 min-w-11 cursor-pointer border-l-2 px-2.5 py-2 text-[11px] font-black tracking-[0.08em] uppercase transition sm:px-4 sm:text-xs sm:tracking-[0.16em] {view ===
						'map'
							? 'bg-primary-500 text-surface-950'
							: 'bg-surface-950 text-surface-50 hover:bg-surface-800'}"
						aria-pressed={view === 'map'}
						onclick={() => selectView('map')}
					>
						Map
					</button>
				</div>
			</div>
		</div>
	</section>

	<!-- RIDE LISTING DIRECTORY -->
	<section
		id="ride-list"
		class="bg-surface-950 text-surface-50 flex scroll-mt-[var(--app-header-height)] flex-col gap-6 px-4 py-3 sm:px-10 sm:py-5 lg:px-12 lg:py-6"
		bind:this={rideListEl}
		aria-labelledby="directory-heading"
	>
		<h2 id="directory-heading" class="sr-only">Public ride listings</h2>

		{#if view === 'list'}
			{#if rides.length}
				<svg width="0" height="0" class="sr-only" aria-hidden="true">
					<defs>
						<symbol
							id="ride-icon-repeat"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="m2 9 3-3 3 3" />
							<path d="M13 18H7a2 2 0 0 1-2-2V6" />
							<path d="m22 15-3 3-3-3" />
							<path d="M11 6h6a2 2 0 0 1 2 2v10" />
						</symbol>
						<symbol
							id="ride-icon-pin"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path
								d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"
							/>
							<circle cx="12" cy="10" r="3" />
						</symbol>
						<symbol
							id="ride-icon-ruler"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path
								d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z"
							/>
							<path d="m14.5 12.5 2-2" />
							<path d="m11.5 9.5 2-2" />
							<path d="m8.5 6.5 2-2" />
							<path d="m17.5 15.5 2-2" />
						</symbol>
						<symbol
							id="ride-icon-clock"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M16 14v2.2l1.6 1" />
							<path d="M16 2v3" />
							<path d="M21 7.338V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h2.338" />
							<path d="M3 9h5.859" />
							<path d="M8 2v3" />
							<circle cx="16" cy="16" r="6" />
						</symbol>
						<symbol
							id="ride-icon-elevation"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M16 7h6v6" />
							<path d="m22 7-8.5 8.5-5-5L2 17" />
						</symbol>
						<symbol
							id="ride-icon-users"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
							<circle cx="9" cy="7" r="4" />
							<path d="M22 21v-2a4 4 0 0 0-3-3.87" />
							<path d="M16 3.13a4 4 0 0 1 0 7.75" />
						</symbol>
						<symbol
							id="ride-icon-arrow"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M5 12h14" />
							<path d="m12 5 7 7-7 7" />
						</symbol>
					</defs>
				</svg>
				<div
					class="border-surface-800 grid min-w-0 grid-cols-1 border-t border-l md:grid-cols-2 xl:grid-cols-3"
					transition:slide={{ duration: 220 }}
				>
					{#each rides as ride, i (ride.id ?? ride.slug)}
						{@const cardTzBadge = rideTimezoneBadge(ride)}
						{@const hasCardImage = hasCustomRideImage(ride)}
						{@const rawCardImg = hasCardImage
							? getCustomRideImage(ride, { width: 768, height: 432, quality: 64 })
							: ''}
						{@const cardImg = cardImageUrl(ride)}
						{@const cardLevels = nonDefaultDifficulties(ride)}
						{@const cardDisciplines = nonDefaultDisciplines(ride)}
						{@const metaBits = rideMeta(ride)}
						{@const isPrivateRsvp = ride.rideDetails?.participant_visibility === 'private'}
						{@const isCardUnclaimed = !ride.hostUserId && !ride.hostGroupId}
						{@const cardExternalMeta = classifyExternalRideUrl(
							normalizeExternalRideUrl(
								ride.externalEventUrl ?? ride.rideDetails?.external_event_url
							) ||
								(isCardUnclaimed
									? normalizeExternalRideUrl(
											ride.externalGroupUrl ?? ride.rideDetails?.external_group_url
										)
									: null)
						)}
						{@const hasLocationData = Boolean(
							ride.startLocationName ||
							ride.startLocationAddress ||
							ride.group?.city ||
							ride.group?.state_region
						)}
						{@const cardLocation = hasLocationData ? formatRideCardLocation(ride) : ''}
						{@const hasProximityDistance = Boolean(
							data?.proximityActive && Number.isFinite(ride.distanceMiles)
						)}
						<article
							class="group bg-surface-950 text-surface-50 border-surface-800 hover:bg-surface-900 relative flex h-full flex-col border-r border-b transition"
						>
							{#if hasCardImage}
								<div class="bg-surface-900 relative aspect-[16/10] w-full overflow-hidden">
									<img
										src={cardImg || DEFAULT_RIDE_IMAGE_URL}
										alt={ride.title}
										class="h-full w-full object-cover"
										loading={i === 0 ? 'eager' : 'lazy'}
										fetchpriority={i === 0 ? 'high' : undefined}
										width="768"
										height="432"
										decoding="async"
										use:watchImageError={{
											fallbackSrc: DEFAULT_RIDE_IMAGE_URL,
											onError: () => markImageFailed(rawCardImg)
										}}
									/>
									<span
										class="bg-primary-500 text-surface-950 absolute top-0 left-0 inline-flex max-w-full flex-wrap items-center gap-1.5 px-3 py-1.5 text-xs leading-snug font-black tracking-[0.12em] wrap-anywhere uppercase"
									>
										<span>{formatNext(ride)}</span>
										{#if cardTzBadge}
											<span
												class="bg-surface-950 text-primary-500 shrink-0 px-1.5 py-0.5 text-[10px] leading-none font-black tracking-[0.14em] uppercase"
											>
												{cardTzBadge}
											</span>
										{/if}
									</span>
									{#if !ride.hostUserId && !ride.hostGroupId}
										<span
											class="bg-tertiary-500 text-surface-950 absolute right-0 bottom-0 px-3 py-1.5 text-xs font-black tracking-[0.16em] uppercase"
										>
											Unclaimed
										</span>
									{/if}
								</div>
							{/if}

							<div class="flex flex-1 flex-col gap-4 p-6">
								<div class="flex flex-wrap items-center gap-2">
									<span class="text-tertiary-500 text-xl font-black italic tabular-nums">
										{String((currentPage - 1) * ridesPerPage + i + 1).padStart(2, '0')}
									</span>
									{#if !hasCardImage}
										<span
											class="bg-primary-500 text-surface-950 inline-flex max-w-full flex-wrap items-center gap-1.5 px-2.5 py-1 text-xs leading-snug font-black wrap-anywhere uppercase"
										>
											<span>{formatNext(ride)}</span>
											{#if cardTzBadge}
												<span
													class="bg-surface-950 text-primary-500 shrink-0 px-1.5 py-0.5 text-[10px] leading-none font-black tracking-[0.14em] uppercase"
												>
													{cardTzBadge}
												</span>
											{/if}
										</span>
										{#if !ride.hostUserId && !ride.hostGroupId}
											<span
												class="bg-tertiary-500 text-surface-950 px-2.5 py-1 text-xs font-black tracking-[0.16em] uppercase"
											>
												Unclaimed
											</span>
										{/if}
									{/if}
									{#if ride.group?.name}
										{#if ride.group?.slug}
											<a
												class="bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950 relative z-10 inline-flex min-h-11 items-center px-2.5 py-1 text-xs font-bold uppercase underline decoration-2 underline-offset-4"
												href={`/groups/${encodeURIComponent(ride.group.slug)}`}
											>
												{ride.group.name}
											</a>
										{:else}
											<span
												class="bg-secondary-500 text-surface-50 px-2.5 py-1 text-xs font-bold uppercase"
											>
												{ride.group.name}
											</span>
										{/if}
									{/if}
									{#if ride.recurrenceEnabled}
										<span
											class="bg-tertiary-500 text-surface-950 inline-flex items-center gap-1 px-2.5 py-1 text-xs font-black tracking-[0.14em] uppercase"
										>
											<svg class="h-3 w-3" aria-hidden="true">
												<use href="#ride-icon-repeat" />
											</svg>
											{#if Number(ride.seriesOccurrenceCount) > 1}
												Series · {ride.seriesOccurrenceCount} dates
											{:else}
												Series
											{/if}
										</span>
									{/if}
								</div>

								<div>
									<h3
										class="text-surface-50! group-hover:text-primary-500! m-0 text-2xl leading-tight font-black uppercase"
									>
										<a
											href={`/ride/${ride.slug}`}
											class="text-surface-50! group-hover:text-primary-500! focus-visible:after:outline-primary-500 inline-flex min-h-11 items-center after:absolute after:inset-0 after:z-[1] after:content-[''] hover:no-underline focus-visible:outline-none focus-visible:after:outline-[3px] focus-visible:after:outline-offset-4"
										>
											{ride.title}
										</a>
									</h3>
									{#if ride.summary}
										<p class="text-surface-300 m-0 mt-2 line-clamp-2 text-sm leading-relaxed">
											{ride.summary}
										</p>
									{/if}
								</div>

								{#if cardLocation || hasProximityDistance}
									<div class="text-surface-300 flex flex-col gap-1 text-sm">
										<div class="flex items-center gap-2 font-medium">
											<svg class="text-primary-500 h-4 w-4 shrink-0" aria-hidden="true">
												<use href="#ride-icon-pin" />
											</svg>
											<span class="truncate">
												{#if hasProximityDistance}
													<span class="text-primary-500 font-bold"
														>{Math.round(ride.distanceMiles)} mi</span
													>{#if cardLocation}
														· {cardLocation}{/if}
												{:else}
													{cardLocation}
												{/if}
											</span>
										</div>
										{#if ride.startLocationAddress && ride.startLocationAddress !== cardLocation && ride.startLocationAddress !== ride.startLocationName}
											<div class="truncate pl-6 text-xs opacity-80">
												{ride.startLocationAddress}
											</div>
										{/if}
									</div>
								{/if}

								{#if cardLevels.length || cardDisciplines.length || metaBits.length}
									<div class="flex flex-wrap gap-1.5">
										{#each cardLevels as level (level.name)}
											<span
												class="bg-primary-500 text-surface-950 px-2.5 py-1 text-xs font-black uppercase"
											>
												{level.name}
											</span>
										{/each}
										{#each cardDisciplines as discipline (discipline.name)}
											<span
												class="bg-secondary-500 text-surface-50 px-2.5 py-1 text-xs font-bold uppercase"
											>
												{discipline.name}
											</span>
										{/each}
										{#each metaBits as meta (meta.label)}
											<span
												class="border-surface-700 text-surface-200 inline-flex items-center gap-1 border px-2.5 py-1 text-xs font-bold uppercase"
											>
												<svg class="h-3 w-3" aria-hidden="true">
													<use href={`#${meta.iconId}`} />
												</svg>
												{meta.label}
											</span>
										{/each}
									</div>
								{/if}

								<div
									class="border-surface-800 mt-auto flex items-center justify-between gap-3 border-t pt-4"
								>
									{#if isCardUnclaimed && (ride.externalOrganizerName || ride.rideDetails?.external_organizer_name)}
										<div
											class="text-surface-300 flex min-w-0 items-center gap-1.5 text-xs font-bold uppercase"
										>
											<svg class="h-3.5 w-3.5 shrink-0" aria-hidden="true">
												<use href="#ride-icon-users" />
											</svg>
											<span class="truncate">
												{ride.externalOrganizerName || ride.rideDetails?.external_organizer_name}
											</span>
										</div>
									{:else if cardExternalMeta}
										<div
											class="text-surface-300 flex min-w-0 items-center gap-1.5 text-xs font-bold uppercase"
										>
											<svg class="h-3.5 w-3.5 shrink-0" aria-hidden="true">
												<use href="#ride-icon-users" />
											</svg>
											<span class="truncate">{cardExternalMeta.cardLabel}</span>
										</div>
									{:else if isPrivateRsvp}
										<div
											class="text-surface-300 flex items-center gap-1.5 text-xs font-bold uppercase"
										>
											<svg class="h-3.5 w-3.5" aria-hidden="true">
												<use href="#ride-icon-users" />
											</svg>
											<span>Private RSVP list</span>
										</div>
									{/if}
									<span
										class="text-primary-500 ml-auto inline-flex items-center gap-1.5 text-xs font-black tracking-[0.16em] uppercase"
									>
										View ride
										<svg class="h-4 w-4 transition group-hover:translate-x-1" aria-hidden="true">
											<use href="#ride-icon-arrow" />
										</svg>
									</span>
								</div>
							</div>
						</article>
					{/each}
				</div>

				{#if totalPages > 1}
					<nav
						bind:this={ridePaginationNavEl}
						class="border-surface-800 flex items-center justify-end border-t-2 pt-6"
						aria-label="Ride pages"
					>
						<div class="border-surface-50 flex max-w-full items-stretch border-[3px]">
							<button
								type="button"
								class="bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 min-h-11 min-w-11 cursor-pointer px-3 py-2.5 text-xs font-black tracking-[0.1em] whitespace-nowrap uppercase transition aria-disabled:cursor-not-allowed aria-disabled:opacity-40 sm:px-5 sm:tracking-[0.16em]"
								onclick={() => changeRidePage(currentPage - 1)}
								aria-disabled={currentPage <= 1 || navigating.to !== null}
							>
								Previous
							</button>
							<span
								class="border-surface-50 bg-surface-900 text-primary-500 inline-flex min-h-11 items-center justify-center gap-1.5 border-x-[3px] px-3 py-2.5 text-xs font-black tracking-[0.1em] whitespace-nowrap uppercase tabular-nums sm:px-5 sm:tracking-[0.16em]"
								aria-current="page"
							>
								{#if navigating.to !== null}
									<IconLoader2
										class="text-primary-500 h-4 w-4 shrink-0 motion-safe:animate-spin"
										aria-hidden="true"
									/>
								{/if}
								Page {currentPage} of {totalPages}
							</span>
							<button
								type="button"
								class="bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 min-h-11 min-w-11 cursor-pointer px-3 py-2.5 text-xs font-black tracking-[0.1em] whitespace-nowrap uppercase transition aria-disabled:cursor-not-allowed aria-disabled:opacity-40 sm:px-5 sm:tracking-[0.16em]"
								onclick={() => changeRidePage(currentPage + 1)}
								aria-disabled={currentPage >= totalPages || navigating.to !== null}
							>
								Next
							</button>
						</div>
					</nav>
				{/if}
			{:else}
				<div class="border-surface-50 flex flex-col items-start gap-6 border-t-2 pt-10">
					<IconBike class="text-primary-500 h-12 w-12" aria-hidden="true" />
					<div class="flex flex-col gap-2">
						<h3 class="text-surface-50! m-0 text-3xl font-black uppercase italic">
							{resultsTruncated && totalRidesIsLowerBound
								? `No matches in the first ${formatStatNumber(safetyCeiling)} rides scanned`
								: 'No rides match that filter yet'}
						</h3>
						<p class="text-surface-300 m-0 max-w-xl text-base leading-relaxed">
							{resultsTruncated && totalRidesIsLowerBound
								? 'Add a keyword or difficulty filter to narrow the search window, or clear filters to browse all rides.'
								: 'Try a broader search, switch difficulty or location filters, or share a new community ride above.'}
						</p>
					</div>
					{#if hasClearableScope}
						<div class="flex flex-wrap gap-3">
							<button
								type="button"
								class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 min-h-11 cursor-pointer border-[3px] px-6 py-3 text-sm font-black uppercase transition"
								onclick={clearFilters}
							>
								Clear filters
							</button>
							{#if data?.proximityActive}
								<button
									type="button"
									class="bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950 min-h-11 cursor-pointer px-6 py-3 text-sm font-black uppercase transition"
									onclick={() => setScopeMode('date')}
								>
									Browse all rides
								</button>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
		{:else if view === 'calendar'}
			<div transition:slide class="flex flex-col gap-6">
				<div class="flex flex-wrap items-center justify-between gap-4">
					<h3
						aria-live="polite"
						aria-atomic="true"
						class="text-surface-50! m-0 text-3xl font-black uppercase italic"
					>
						{calendarHeaderText}
					</h3>
					<div class="border-surface-50 flex border-[3px]">
						<button
							type="button"
							class="bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 min-h-11 min-w-11 cursor-pointer px-4 py-2 text-xs font-black uppercase transition"
							onclick={() => changeMonth(-1)}
						>
							Prev
						</button>
						<button
							type="button"
							class="border-surface-50 bg-surface-950 text-primary-500 hover:bg-primary-500 hover:text-surface-950 min-h-11 min-w-11 cursor-pointer border-x-[3px] px-4 py-2 text-xs font-black uppercase transition"
							onclick={resetCalendarToToday}
						>
							Today
						</button>
						<button
							type="button"
							class="bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 min-h-11 min-w-11 cursor-pointer px-4 py-2 text-xs font-black uppercase transition"
							onclick={() => changeMonth(1)}
						>
							Next
						</button>
					</div>
				</div>

				<div class="border-surface-50 flex flex-col border-t-2 sm:hidden">
					{#if mobileMonthDays.length === 0}
						<p class="text-surface-300 m-0 px-3 py-6 text-sm font-bold uppercase">
							No rides this month.
						</p>
						{#if hasClearableScope}
							<div class="pb-4">
								<button
									type="button"
									class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 min-h-11 cursor-pointer border-[3px] px-5 py-2.5 text-xs font-black uppercase transition"
									onclick={clearFilters}
								>
									Clear filters
								</button>
							</div>
						{/if}
					{:else}
						{#each mobileMonthDays as day (day.key)}
							<div
								class="border-surface-800 border-b py-4 {day.inMonth
									? 'text-surface-50'
									: 'text-surface-300'}"
							>
								<div class="flex items-center justify-between">
									<div class="text-sm font-black uppercase">
										{new Intl.DateTimeFormat(undefined, {
											weekday: 'short',
											month: 'short',
											day: 'numeric'
										}).format(day.date)}
									</div>
									<div class="text-primary-500 text-xs font-bold uppercase">
										{day.items.length} ride{day.items.length === 1 ? '' : 's'}
									</div>
								</div>
								<div class="mt-3 flex flex-col gap-2">
									{#each day.items as ride (ride.occurrenceId ?? ride.id ?? ride.slug)}
										{@const mobileTzBadge = rideTimezoneBadge(ride)}
										<a
											class="group bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex min-h-11 flex-wrap items-center gap-1.5 px-3 py-2 text-xs font-bold transition hover:no-underline"
											href={rideCalendarHref(ride)}
										>
											<span
												class="text-primary-500 group-hover:text-surface-950 shrink-0 font-black tabular-nums"
											>
												{formatRideTime(ride)}
											</span>
											{#if mobileTzBadge}
												<span
													class="bg-surface-950 text-primary-500 shrink-0 px-1.5 py-0.5 text-[10px] leading-none font-black tracking-[0.14em] uppercase"
												>
													{mobileTzBadge}
												</span>
											{/if}
											<span class="min-w-0 wrap-anywhere">— {ride.title}</span>
										</a>
									{/each}
								</div>
							</div>
						{/each}
					{/if}
				</div>

				<table
					class="hidden w-full table-fixed border-collapse sm:table"
					aria-label={calendarHeaderText}
				>
					<thead>
						<tr
							class="bg-primary-500 text-surface-950 text-center text-xs font-black tracking-[0.2em] uppercase"
						>
							<th scope="col" class="py-2.5">Sun</th>
							<th scope="col" class="py-2.5">Mon</th>
							<th scope="col" class="py-2.5">Tue</th>
							<th scope="col" class="py-2.5">Wed</th>
							<th scope="col" class="py-2.5">Thu</th>
							<th scope="col" class="py-2.5">Fri</th>
							<th scope="col" class="py-2.5">Sat</th>
						</tr>
					</thead>
					<tbody class="border-surface-800 border-t border-l">
						{#each calendarMatrix as week (week[0].key)}
							<tr>
								{#each week as day (day.key)}
									<td
										class="border-surface-800 border-r border-b p-0 text-left align-top {day.inMonth
											? 'bg-surface-950 text-surface-50'
											: 'bg-surface-900 text-surface-300'}"
									>
										<div
											class="flex h-32 flex-col p-2 pointer-coarse:h-auto pointer-coarse:min-h-32"
										>
											<div class="text-xs font-black tabular-nums">
												<span aria-hidden="true">{day.date.getDate()}</span>
												<span class="sr-only">{calendarDayFormat.format(day.date)}</span>
											</div>
											<div
												class="mt-1.5 flex flex-col gap-1 overflow-y-auto pointer-coarse:overflow-visible"
											>
												{#if day.items.length === 0}
													<p class="text-surface-300 m-0 text-[11px]">No rides</p>
												{:else}
													{#each day.items.slice(0, 3) as ride (ride.occurrenceId ?? ride.id ?? ride.slug)}
														{@const chipTzBadge = rideTimezoneBadge(ride)}
														<a
															class="bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex min-w-0 items-center gap-1 overflow-hidden px-1.5 py-1 text-[11px] font-bold transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:flex-wrap pointer-coarse:content-center"
															href={rideCalendarHref(ride)}
														>
															<span class="shrink-0 font-black tabular-nums">
																{formatRideTime(ride)}
															</span>
															{#if chipTzBadge}
																<span
																	class="bg-surface-950 text-primary-500 shrink-0 px-1 py-0.5 text-[9px] leading-none font-black tracking-wider uppercase"
																>
																	{chipTzBadge}
																</span>
															{/if}
															<span class="min-w-0 truncate">{ride.title}</span>
														</a>
													{/each}
												{/if}
											</div>
											{#if day.items.length > 3}
												<CalendarDayOverflow
													dateLabel={calendarDayFormat.format(day.date)}
													itemLabel="rides"
													hiddenCount={day.items.length - 3}
													items={day.items.map((ride) => ({
														href: rideCalendarHref(ride),
														title: ride.title,
														time: formatRideTime(ride),
														timezoneBadge: rideTimezoneBadge(ride)
													}))}
												/>
											{/if}
										</div>
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else if view === 'map'}
			<div transition:slide class="flex flex-col gap-4">
				<DirectoryMapExplorer
					regionLabel="Community ride locations map"
					items={rideMapItems}
					itemNounSingular="ride"
					itemNounPlural="rides"
					cluster
					shellClass="border-surface-50 border-[3px]"
					canvasClass="h-[480px] w-full"
					footerHint="Activate a ride pin or cluster to inspect details here. Listings without mapped coordinates are hidden from the map view."
				/>
			</div>
		{/if}
	</section>
</div>
