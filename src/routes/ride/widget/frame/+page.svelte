<script>
	import {
		buildMonthGrid,
		formatEventTime,
		formatRideDayBlock,
		formatRideSchedule,
		getTimezoneBadge,
		getViewerTimezone,
		matchesCivilDateRange,
		parseCalendarDate,
		toCivilDateKey,
		toEventDateKey
	} from '#lib/calendar/monthGrid';
	import DirectoryMapExplorer from '#lib/components/map/DirectoryMapExplorer.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { acquireDocumentScrollLock } from '#lib/components/ui/modalDialog.js';
	import { focusScrollTarget, isElementVisibleAndFocusable } from '#lib/client/focusTarget.js';
	import { isValidLatLng } from '#lib/map/leaflet';
	import { watchImageError } from '#lib/media/optimized';
	import { getCustomRideImage, hasCustomRideImage } from '#lib/rides/media';
	import { matchesRideSearchTokens, tokenizeRideSearchQuery } from '#lib/rides/search.js';
	import { browser } from '$app/env';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconCalendarRange from '@lucide/svelte/icons/calendar-range';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconList from '@lucide/svelte/icons/list';
	import IconMap from '@lucide/svelte/icons/map';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import { flushSync, onDestroy, onMount, tick } from 'svelte';
	import { slide } from 'svelte/transition';
	import {
		extractRideCity,
		extractRideState,
		formatRideCardLocation,
		formatRideWidgetTitle
	} from '#lib/rides/widgetConfig';

	const { data } = $props();

	const DIFFICULTY_COLORS = {
		beginner: '#34d399',
		easy: '#22c55e',
		casual: '#14b8a6',
		family: '#84cc16',
		intermediate: '#f59e0b',
		moderate: '#f59e0b',
		challenging: '#f97316',
		advanced: '#ef4444',
		expert: '#a855f7',
		uncategorized: '#64748b'
	};
	const DIFFICULTY_FALLBACK_PALETTE = [
		'#06b6d4',
		'#84cc16',
		'#f59e0b',
		'#ef4444',
		'#a855f7',
		'#14b8a6',
		'#eab308',
		'#f43f5e'
	];

	/** @type {'list' | 'calendar' | 'map' | null} */
	let selectedView = $state(null);
	/** @type {Record<string, boolean>} */
	let failedWidgetImageUrls = $state({});
	/** @param {string} url */
	function markWidgetImageFailed(url) {
		if (!url || failedWidgetImageUrls[url]) return;
		failedWidgetImageUrls = { ...failedWidgetImageUrls, [url]: true };
	}
	let search = $state('');
	let selectedDifficulty = $state('all');
	let locationFilter = $state('');
	let datePreset = $state('anytime');
	let customStartDate = $state('');
	let customEndDate = $state('');
	let pageNumber = $state(1);
	let calendarReference = $state(startOfMonth(new Date()));
	let now = $state(new Date());
	let viewerTimezone = $state('UTC');
	/** @type {{ open: boolean, dateLabel: string, rides: any[] }} */
	let dayModal = $state({ open: false, dateLabel: '', rides: [] });
	/** @type {HTMLDialogElement | null} */
	let dayDialog = $state(null);
	/** @type {any} */
	let dayModalTrigger = null;
	/** @type {(() => void) | null} */
	let releaseDayModalScrollLock = null;
	/** @type {HTMLButtonElement | null} */
	let dayModalCloseButton = $state(null);
	/** @type {HTMLElement | null} */
	let calendarViewEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);

	const PAGE_SIZE = 8;
	/** @type {Record<string, any>} */
	const config = $derived(data?.config ?? {});
	const defaultTabView = $derived(
		['list', 'calendar', 'map'].includes(config?.defaultTab) ? config.defaultTab : 'list'
	);
	const view = $derived(selectedView ?? defaultTabView);
	const rides = $derived((data?.rides ?? []).filter(Boolean));
	const frameNotice = $derived.by(() => {
		if (data?.notice && typeof data.notice === 'object') {
			return data.notice;
		}
		if (data?.geocodeUnmatched) {
			return {
				kind: 'unresolved_radius',
				title: 'Unable to resolve widget location',
				message: data.geocodeQuery
					? `We couldn’t match “${data.geocodeQuery}” to a map location. Check the postal code, city, or state to filter rides by distance.`
					: 'Radius filtering requires a city, postal code, or coordinates.',
				builderHref: '/ride/widget'
			};
		}
		return null;
	});
	const showFilters = $derived(Boolean(config.showUserFilters));
	const resolvedTheme = $derived.by(() => {
		if (config.theme === 'light' || config.theme === 'dark') return config.theme;
		if (browser && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
		return 'light';
	});

	const searchTokens = $derived(tokenizeRideSearchQuery(search));

	const baseFilteredRides = $derived(
		rides.filter((ride) => {
			if (!showFilters) return true;

			const matchesQuery = matchesRideSearchTokens(ride, searchTokens);

			const locationQuery = locationFilter.trim().toLowerCase();
			const locationTokens = locationQuery
				.replace(/[^a-z0-9]+/g, ' ')
				.split(/\s+/)
				.filter(Boolean);
			const locationHaystack = [
				ride.startLocationName,
				ride.startLocationAddress,
				ride.group?.city,
				ride.group?.state_region,
				ride.group?.zip_code,
				extractRideCity(ride),
				extractRideState(ride)
			]
				.filter(Boolean)
				.join(' ')
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, ' ');
			const matchesLocation =
				!locationTokens.length || locationTokens.every((token) => locationHaystack.includes(token));

			const rideOccurrences = getRideOccurrences(ride);
			const inDateRange = rideOccurrences.length
				? rideOccurrences.some((occ) =>
						matchesDateRange(
							toEventDateKey(occ.start, ride?.timezone),
							datePreset,
							customStartDate,
							customEndDate
						)
					)
				: matchesDateRange('', datePreset, customStartDate, customEndDate);

			return matchesQuery && matchesLocation && inDateRange;
		})
	);

	const filteredRides = $derived(
		baseFilteredRides.filter((ride) => {
			if (!showFilters || selectedDifficulty === 'all') return true;
			return getRideDifficultyLabel(ride) === selectedDifficulty;
		})
	);

	const hasActiveUserFilters = $derived(
		Boolean(
			search.trim() ||
			selectedDifficulty !== 'all' ||
			locationFilter.trim() ||
			datePreset !== 'anytime' ||
			customStartDate ||
			customEndDate
		)
	);

	async function focusSearchOrMain() {
		await tick();
		if (searchInputEl?.isConnected && isElementVisibleAndFocusable(searchInputEl)) {
			searchInputEl.focus({ preventScroll: true });
			return;
		}
		focusScrollTarget('main-content', { scroll: false });
	}

	async function clearSearch() {
		search = '';
		await focusSearchOrMain();
	}

	async function clearUserFilters() {
		search = '';
		selectedDifficulty = 'all';
		locationFilter = '';
		datePreset = 'anytime';
		customStartDate = '';
		customEndDate = '';
		await focusSearchOrMain();
	}

	const totalPages = $derived(Math.max(1, Math.ceil(filteredRides.length / PAGE_SIZE)));
	const pagedRides = $derived(
		filteredRides.slice((pageNumber - 1) * PAGE_SIZE, pageNumber * PAGE_SIZE)
	);
	const widgetFilterKey = $derived(
		`${search.trim().toLowerCase()}|${selectedDifficulty}|${locationFilter.trim().toLowerCase()}|${datePreset}|${customStartDate}|${customEndDate}|${pageNumber}`
	);
	const widgetStatusMessage = $derived.by(() => {
		if (filteredRides.length === 0) {
			if (frameNotice && !hasActiveUserFilters) {
				return `${frameNotice.title}. ${frameNotice.message}`;
			}
			return '0 rides matching current filters. No rides match the current filters.';
		}
		const countLabel = `${filteredRides.length} ${filteredRides.length === 1 ? 'ride' : 'rides'} matching current filters`;
		if (view === 'list' && totalPages > 1) {
			return `${countLabel}. Page ${pageNumber} of ${totalPages}.`;
		}
		return countLabel;
	});

	const datedRides = $derived.by(() => {
		/** @type {any[]} */
		const entries = [];
		const seen = new Set();
		const activeDateFilter = showFilters && datePreset !== 'anytime';

		for (const ride of filteredRides) {
			const rideOccurrences = getRideOccurrences(ride);
			for (const occ of rideOccurrences) {
				const start = parseRideDate(occ.start);
				const dateKey = start ? toEventDateKey(start, ride?.timezone) : '';
				if (!start || !dateKey) continue;
				if (
					activeDateFilter &&
					!matchesDateRange(dateKey, datePreset, customStartDate, customEndDate)
				) {
					continue;
				}
				const occurrenceKey = `${ride.id ?? ride.slug}:${occ.start}`;
				if (seen.has(occurrenceKey)) continue;
				seen.add(occurrenceKey);
				entries.push({
					...ride,
					occurrenceId: occ.occurrenceId ?? null,
					nextOccurrenceStart: occ.start,
					nextOccurrenceEnd: occ.end,
					_calendarStart: start,
					_calendarDateKey: dateKey,
					_occurrenceKey: occurrenceKey
				});
			}
		}

		entries.sort(
			(a, b) =>
				a._calendarStart.getTime() - b._calendarStart.getTime() ||
				String(a.title ?? '').localeCompare(String(b.title ?? ''))
		);
		return entries;
	});

	const ridesByDate = $derived(
		datedRides.reduce((acc, ride) => {
			const key = ride._calendarDateKey;
			if (!key) return acc;
			(acc[key] ??= []).push(ride);
			return acc;
		}, /** @type {Record<string, any[]>} */ ({}))
	);

	const calendarMatrix = $derived(buildMonthGrid(calendarReference, ridesByDate, toCivilDateKey));
	const calendarHeader = $derived.by(() =>
		new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(calendarReference)
	);
	const calendarMonthSummary = $derived.by(() => {
		let scheduledDates = 0;
		const hostKeys = new Set();
		for (const week of calendarMatrix) {
			for (const day of week) {
				if (!day.inMonth) continue;
				scheduledDates += day.items.length;
				for (const item of day.items) {
					const host =
						item?.group?.slug ||
						item?.group?.name ||
						item?.externalOrganizerName ||
						item?.rideDetails?.external_organizer_name;
					if (host) hostKeys.add(String(host).trim().toLowerCase());
				}
			}
		}
		if (scheduledDates === 0) return '';
		const parts = [];
		const scopeLabel =
			data?.center?.label ||
			(config.city && config.state ? `${config.city}, ${config.state}` : config.location || '');
		if (scopeLabel) parts.push(scopeLabel);
		parts.push(`${scheduledDates} scheduled ${scheduledDates === 1 ? 'date' : 'dates'}`);
		if (hostKeys.size > 0) {
			parts.push(`${hostKeys.size} active ${hostKeys.size === 1 ? 'host' : 'hosts'}`);
		}
		return parts.join(' · ');
	});

	const legendEntries = $derived.by(() => {
		const names = new Set();
		for (const ride of baseFilteredRides) {
			names.add(getRideDifficultyLabel(ride));
		}
		return Array.from(names).map((name) => ({ name, color: difficultyColor(name) }));
	});

	$effect(() => {
		void filteredRides;
		pageNumber = 1;
	});

	$effect(() => {
		if (pageNumber > totalPages) pageNumber = totalPages;
		if (pageNumber < 1) pageNumber = 1;
	});

	function parseRideDate(value) {
		return parseCalendarDate(value);
	}

	/**
	 * Resolve all scheduled occurrences for a ride from compact `[starts_at, ends_at]` or
	 * `[starts_at, ends_at, occurrenceId]` tuples with fallback to `nextOccurrenceStart`.
	 * @param {any} ride
	 * @returns {Array<{ start: string, end: string | null, occurrenceId: string | null }>}
	 */
	function getRideOccurrences(ride) {
		if (Array.isArray(ride?.occurrences) && ride.occurrences.length > 0) {
			/** @type {Array<{ start: string, end: string | null, occurrenceId: string | null }>} */
			const normalized = [];
			for (const entry of ride.occurrences) {
				if (Array.isArray(entry)) {
					const start = typeof entry[0] === 'string' ? entry[0].trim() : '';
					if (start) {
						const rawId = entry[2];
						const occurrenceId =
							rawId !== null && rawId !== undefined && String(rawId).trim()
								? String(rawId).trim()
								: null;
						normalized.push({
							start,
							end: typeof entry[1] === 'string' && entry[1].trim() ? entry[1].trim() : null,
							occurrenceId
						});
					}
				} else if (entry && typeof entry === 'object') {
					const start = String(entry.starts_at ?? entry.start ?? '').trim();
					if (start) {
						const endRaw = entry.ends_at ?? entry.end ?? null;
						const rawId = entry.occurrenceId ?? entry.occurrence_id ?? entry.id ?? null;
						const occurrenceId =
							rawId !== null && rawId !== undefined && String(rawId).trim()
								? String(rawId).trim()
								: null;
						normalized.push({
							start,
							end: typeof endRaw === 'string' && endRaw.trim() ? endRaw.trim() : null,
							occurrenceId
						});
					}
				}
			}
			if (normalized.length > 0) return normalized;
		}
		if (ride?.nextOccurrenceStart) {
			const rawId = ride?.occurrenceId ?? ride?.nextOccurrenceId ?? null;
			const occurrenceId =
				rawId !== null && rawId !== undefined && String(rawId).trim() ? String(rawId).trim() : null;
			return [
				{
					start: String(ride.nextOccurrenceStart),
					end: ride?.nextOccurrenceEnd ? String(ride.nextOccurrenceEnd) : null,
					occurrenceId
				}
			];
		}
		return [];
	}

	/**
	 * @param {any} ride
	 */
	function rideCalendarHref(ride) {
		const base = `/ride/${ride.slug}`;
		const occurrenceId = ride?.occurrenceId != null ? String(ride.occurrenceId).trim() : '';
		return occurrenceId ? `${base}?occurrenceId=${encodeURIComponent(occurrenceId)}` : base;
	}

	function startOfMonth(date) {
		return new Date(date.getFullYear(), date.getMonth(), 1);
	}

	const todayKey = $derived(toCivilDateKey(now));

	function matchesDateRange(rideDateKey, preset, startDateRaw, endDateRaw) {
		return matchesCivilDateRange(rideDateKey, preset, {
			todayKey,
			customStartDate: startDateRaw,
			customEndDate: endDateRaw
		});
	}

	function formatNext(ride) {
		if (!ride?.nextOccurrenceStart) return 'Schedule coming soon';
		return (
			formatRideSchedule(ride.nextOccurrenceStart, ride.nextOccurrenceEnd, ride.timezone, {
				includeWeekday: true,
				includeEnd: false
			}) || 'Schedule coming soon'
		);
	}

	function formatDayCellDate(ride) {
		return formatRideDayBlock(ride?.nextOccurrenceStart, ride?.timezone);
	}

	function formatRideShortTime(ride) {
		return formatEventTime(ride?.nextOccurrenceStart, ride?.timezone);
	}

	function rideTimezoneBadge(ride) {
		return getTimezoneBadge(ride?.nextOccurrenceStart, ride?.timezone, viewerTimezone);
	}

	function rideTitle(ride) {
		return formatRideWidgetTitle(ride, /** @type {any} */ (config));
	}

	function changeMonth(offset) {
		const next = new Date(calendarReference);
		next.setMonth(next.getMonth() + offset);
		calendarReference = startOfMonth(next);
	}

	function releaseDayModalLock() {
		releaseDayModalScrollLock?.();
		releaseDayModalScrollLock = null;
	}

	function openDayModal(day, trigger) {
		if (!day?.items?.length) return;
		dayModalTrigger = trigger;
		flushSync(() => {
			dayModal = {
				open: true,
				dateLabel: new Intl.DateTimeFormat(undefined, {
					weekday: 'long',
					month: 'long',
					day: 'numeric'
				}).format(day.date),
				rides: day.items
			};
		});
		if (dayDialog && !dayDialog.open) {
			dayDialog.showModal();
			if (!releaseDayModalScrollLock) {
				releaseDayModalScrollLock = acquireDocumentScrollLock();
			}
		}
		dayModalCloseButton?.focus();
	}

	function closeDayModal() {
		dayDialog?.close();
	}

	function handleDayModalClose() {
		if (dayDialog?.open || (!dayModal.open && !dayModalTrigger)) return;
		releaseDayModalLock();
		const trigger = dayModalTrigger;
		dayModalTrigger = null;
		flushSync(() => {
			dayModal = { open: false, dateLabel: '', rides: [] };
		});
		if (isElementVisibleAndFocusable(trigger)) {
			focusScrollTarget(trigger, { block: 'nearest', behavior: 'instant' });
			return;
		}
		const fallbackTarget =
			view === 'calendar' && isElementVisibleAndFocusable(calendarViewEl)
				? calendarViewEl
				: '#main-content';
		focusScrollTarget(fallbackTarget, { block: 'start', behavior: 'instant' });
	}

	onDestroy(() => {
		releaseDayModalLock();
	});

	function handleBackdropClick(event) {
		if (event.target === event.currentTarget) {
			closeDayModal();
		}
	}

	function normalizeDifficultyName(name) {
		return (name || '').trim().toLowerCase();
	}

	function getRideDifficultyLabel(ride) {
		const first = (ride?.difficultyLevels ?? []).find((level) => level?.name)?.name;
		return first?.trim() || 'Uncategorized';
	}

	function hashString(value) {
		let hash = 0;
		for (let index = 0; index < value.length; index += 1) {
			hash = (hash << 5) - hash + value.charCodeAt(index);
			hash |= 0;
		}
		return Math.abs(hash);
	}

	function difficultyColor(name) {
		const key = normalizeDifficultyName(name);
		if (!key) return DIFFICULTY_COLORS.uncategorized;
		if (DIFFICULTY_COLORS[key]) return DIFFICULTY_COLORS[key];
		const fallbackIndex = hashString(key) % DIFFICULTY_FALLBACK_PALETTE.length;
		return DIFFICULTY_FALLBACK_PALETTE[fallbackIndex];
	}

	function primaryDifficulty(ride) {
		return getRideDifficultyLabel(ride);
	}

	const widgetMapItems = $derived(
		filteredRides
			.filter((ride) => isValidLatLng(ride?.startLatitude, ride?.startLongitude))
			.map((ride) => {
				const diff = primaryDifficulty(ride);
				const tzBadge = rideTimezoneBadge(ride);
				const organizerName =
					ride.group?.name ||
					ride.externalOrganizerName ||
					ride.rideDetails?.external_organizer_name;
				return {
					id: ride.id ?? ride.slug,
					lat: Number(ride.startLatitude),
					lng: Number(ride.startLongitude),
					title: rideTitle(ride),
					subtitle: [formatNext(ride), tzBadge].filter(Boolean).join(' '),
					meta: [formatRideCardLocation(ride), organizerName].filter(Boolean).join(' · '),
					badge: config.difficultyColors ? diff : '',
					href: `/ride/${ride.slug}`,
					ctaLabel: 'View ride',
					external: true,
					accentColor: config.difficultyColors ? difficultyColor(diff) : '#0ea5e9'
				};
			})
	);

	onMount(() => {
		now = new Date();
		viewerTimezone = getViewerTimezone('UTC') || 'UTC';
		const minuteTimer = window.setInterval(() => {
			now = new Date();
		}, 60_000);
		return () => {
			window.clearInterval(minuteTimer);
		};
	});
</script>

<svelte:head>
	<title>3FP Ride Directory Widget</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div class={`ride-widget-shell theme-${resolvedTheme} density-${config.density}`}>
	<header class="widget-shell-header">
		<h1 class="sr-only">Ride directory</h1>
		<!-- ── Header: subtitle + tabs ── -->
		<div class="widget-header">
			<div class="widget-title-wrap">
				{#if data?.center?.label && config?.radiusMiles}
					<p class="widget-subtle">
						<span class="widget-subtle-dot"></span>
						Rides within {config.radiusMiles} mi of {data.center.label}
					</p>
				{/if}
			</div>
			<div class="widget-tabs-wrap">
				<div class="widget-tabs">
					<button
						type="button"
						class:active={view === 'list'}
						aria-pressed={view === 'list'}
						onclick={() => (selectedView = 'list')}
					>
						<IconList class="h-3.5 w-3.5" />
						List
					</button>
					<button
						type="button"
						class:active={view === 'calendar'}
						aria-pressed={view === 'calendar'}
						onclick={() => (selectedView = 'calendar')}
					>
						<IconCalendarRange class="h-3.5 w-3.5" />
						Calendar
					</button>
					<button
						type="button"
						class:active={view === 'map'}
						aria-pressed={view === 'map'}
						onclick={() => (selectedView = 'map')}
					>
						<IconMap class="h-3.5 w-3.5" />
						Map
					</button>
				</div>
				{#if config.showAddButton}
					<a href="/ride/new" target="_blank" rel="noopener noreferrer" class="add-event-btn">
						<IconPlus class="h-3.5 w-3.5" />
						Add event
					</a>
				{/if}
			</div>
		</div>

		<!-- ── Difficulty legend / filter chips ── -->
		{#if config.difficultyColors && legendEntries.length}
			<div class="legend">
				{#if showFilters}
					<button
						type="button"
						class={`legend-chip ${selectedDifficulty === 'all' ? 'active' : ''}`}
						aria-pressed={selectedDifficulty === 'all'}
						onclick={() => (selectedDifficulty = 'all')}
					>
						<i style="background: var(--widget-muted);"></i>
						All Levels
					</button>
				{/if}
				{#each legendEntries as entry}
					{#if showFilters}
						<button
							type="button"
							class={`legend-chip ${selectedDifficulty === entry.name ? 'active' : ''}`}
							aria-pressed={selectedDifficulty === entry.name}
							onclick={() => (selectedDifficulty = entry.name)}
						>
							<i style={`background:${entry.color}`}></i>
							{entry.name}
						</button>
					{:else}
						<span class="legend-chip">
							<i style={`background:${entry.color}`}></i>
							{entry.name}
						</span>
					{/if}
				{/each}
			</div>
		{/if}

		<!-- ── Filters ── -->
		{#if showFilters}
			<div class="widget-filters" transition:slide={{ duration: 180 }}>
				<div class="field search">
					<label for="widget-ride-search">Search</label>
					<div class="search-input-wrap">
						<IconSearch class="search-icon h-3.5 w-3.5" />
						<input
							id="widget-ride-search"
							bind:this={searchInputEl}
							bind:value={search}
							placeholder="Title, location, host..."
						/>
						{#if search}
							<button
								class="search-clear"
								aria-label="Clear search"
								onclick={clearSearch}
								type="button"
							>
								<IconX class="h-3 w-3" />
							</button>
						{/if}
					</div>
				</div>
				<label class="field">
					<span>Date</span>
					<select bind:value={datePreset}>
						<option value="anytime">Anytime</option>
						<option value="today">Today</option>
						<option value="tomorrow">Tomorrow</option>
						<option value="this_week">This week</option>
						<option value="next_week">Next week</option>
						<option value="custom">Custom range</option>
					</select>
				</label>
				<label class="field">
					<span>Location</span>
					<input bind:value={locationFilter} placeholder="City, state, or zip" />
				</label>
				{#if datePreset === 'custom'}
					<label class="field">
						<span>Start date</span>
						<input type="date" bind:value={customStartDate} />
					</label>
					<label class="field">
						<span>End date</span>
						<input type="date" bind:value={customEndDate} />
					</label>
				{/if}
			</div>
		{/if}
	</header>

	<!-- ── Body ── -->
	<LiveStatusRegion message={widgetStatusMessage} announceKey={widgetFilterKey} />
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<main id="main-content" tabindex={-1} class="widget-body">
		{#if frameNotice}
			<div class="widget-notice geocode-notice">
				<IconMapPin class="h-4 w-4 shrink-0" />
				<div class="widget-notice-content" role="status">
					<strong>{frameNotice.title}</strong>
					<span>{frameNotice.message}</span>
				</div>
				{#if frameNotice.builderHref}
					<a
						href={frameNotice.builderHref}
						target="_blank"
						rel="noopener noreferrer"
						class="widget-notice-cta"
					>
						Open builder
					</a>
				{/if}
			</div>
		{/if}
		{#if view === 'list'}
			{#if pagedRides.length}
				<div class="ride-grid">
					{#each pagedRides as ride}
						{@const dt = formatDayCellDate(ride)}
						{@const tzBadge = rideTimezoneBadge(ride)}
						{@const color = difficultyColor(primaryDifficulty(ride))}
						{@const organizerLabel =
							ride.group?.name ||
							ride.externalOrganizerName ||
							ride.rideDetails?.external_organizer_name}
						{@const customRideImage = hasCustomRideImage(ride)
							? getCustomRideImage(ride, { width: 320, height: 220, quality: 64 })
							: ''}
						{@const showRideImage = Boolean(
							customRideImage && !failedWidgetImageUrls[customRideImage]
						)}
						<a
							href={`/ride/${ride.slug}`}
							target="_blank"
							rel="noopener noreferrer"
							class="ride-card {showRideImage ? 'has-image' : 'no-image'}"
							style={config.difficultyColors ? `--diff-color:${color}` : ''}
						>
							<div
								class="date-block"
								style={config.difficultyColors ? `--diff-color:${color}` : ''}
							>
								<strong>{dt.month}</strong>
								<span>{dt.day}</span>
								<small>{dt.time}</small>
								{#if tzBadge}
									<span class="tz-badge">{tzBadge}</span>
								{/if}
							</div>
							{#if showRideImage}
								<img
									src={customRideImage}
									alt={ride.title}
									class="ride-image"
									loading="lazy"
									use:watchImageError={() => markWidgetImageFailed(customRideImage)}
								/>
							{/if}
							<div class="ride-main">
								<div class="ride-card-head">
									<h2>{rideTitle(ride)}</h2>
								</div>
								{#if ride.summary}
									<p class="ride-summary">{ride.summary}</p>
								{/if}
								<div class="ride-card-meta">
									<div class="ride-location">
										<IconMapPin class="h-3.5 w-3.5" />
										<span>{formatRideCardLocation(ride)}</span>
									</div>
									{#if organizerLabel}
										<div class="chip" title={organizerLabel}>
											{organizerLabel}
										</div>
									{/if}
								</div>
							</div>
						</a>
					{/each}
				</div>
				{#if totalPages > 1}
					<nav class="pagination" aria-label="Ride pages">
						<button
							type="button"
							aria-label="Previous ride page"
							aria-disabled={pageNumber <= 1}
							onclick={() => {
								if (pageNumber <= 1) return;
								pageNumber -= 1;
							}}
						>
							<IconChevronLeft class="h-3.5 w-3.5" />
						</button>
						<span aria-current="page">Page {pageNumber} of {totalPages}</span>
						<button
							type="button"
							aria-label="Next ride page"
							aria-disabled={pageNumber >= totalPages}
							onclick={() => {
								if (pageNumber >= totalPages) return;
								pageNumber += 1;
							}}
						>
							<IconChevronRight class="h-3.5 w-3.5" />
						</button>
					</nav>
				{/if}
			{:else if !frameNotice || hasActiveUserFilters}
				<div class="app-empty-state">
					<div class="empty-icon">
						<IconBike class="h-8 w-8" />
					</div>
					<p>No rides match the current filters.</p>
					{#if showFilters && hasActiveUserFilters}
						<button type="button" class="empty-clear" onclick={clearUserFilters}>
							Clear filters
						</button>
					{/if}
				</div>
			{/if}
		{:else if view === 'calendar'}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div
				bind:this={calendarViewEl}
				class="calendar-wrap"
				role="region"
				aria-labelledby="widget-calendar-heading"
				tabindex={-1}
			>
				<div class="calendar-head">
					<div class="calendar-head-title">
						<h2 id="widget-calendar-heading">{calendarHeader}</h2>
						{#if calendarMonthSummary}
							<span class="calendar-summary-badge">{calendarMonthSummary}</span>
						{/if}
					</div>
					<div class="calendar-nav">
						<button type="button" onclick={() => changeMonth(-1)} aria-label="Previous month">
							<IconChevronLeft class="h-4 w-4" />
						</button>
						<button type="button" onclick={() => (calendarReference = startOfMonth(new Date()))}>
							Today
						</button>
						<button type="button" onclick={() => changeMonth(1)} aria-label="Next month">
							<IconChevronRight class="h-4 w-4" />
						</button>
					</div>
				</div>
				<ul class="calendar-agenda space-y-4" aria-label="Rides this month">
					{#each calendarMatrix
						.flat()
						.filter((day) => day.inMonth && day.items.length) as day (day.key)}
						<li>
							<h3 class="font-bold">
								{day.date.toLocaleDateString('en-US', {
									weekday: 'long',
									month: 'short',
									day: 'numeric'
								})}
							</h3>
							<ul class="day-rides">
								{#each day.items as ride (ride._occurrenceKey ?? ride.slug)}
									{@const agendaTzBadge = rideTimezoneBadge(ride)}
									<li>
										<a
											class="flex min-h-11 flex-wrap items-center gap-1.5 wrap-anywhere"
											href={rideCalendarHref(ride)}
											target="_blank"
											rel="noopener noreferrer"
										>
											<span class="font-semibold tabular-nums">{formatRideShortTime(ride)}</span>
											{#if agendaTzBadge}
												<span class="tz-badge">{agendaTzBadge}</span>
											{/if}
											<span>{rideTitle(ride)}</span>
										</a>
									</li>
								{/each}
							</ul>
						</li>
					{:else}
						<li>No rides this month.</li>
					{/each}
				</ul>
				<table class="calendar-table" aria-label="Ride calendar">
					<thead>
						<tr class="calendar-days">
							<th scope="col">Sun</th>
							<th scope="col">Mon</th>
							<th scope="col">Tue</th>
							<th scope="col">Wed</th>
							<th scope="col">Thu</th>
							<th scope="col">Fri</th>
							<th scope="col">Sat</th>
						</tr>
					</thead>
					<tbody>
						{#each calendarMatrix as week}
							<tr class="calendar-week">
								{#each week as day}
									{@const isToday = day.key === todayKey}
									{@const fullDateLabel = day.date.toLocaleDateString('en-US', {
										weekday: 'long',
										month: 'long',
										day: 'numeric',
										year: 'numeric'
									})}
									<td class:out={!day.inMonth} class:today={isToday} class="day-cell">
										<div class="day-cell-inner">
											<div class="day-number" class:today-num={isToday}>
												<span aria-hidden="true">{day.date.getDate()}</span>
												<span class="sr-only">{fullDateLabel}</span>
											</div>
											<div class="day-rides">
												{#each day.items.slice(0, 2) as ride}
													{@const c = difficultyColor(primaryDifficulty(ride))}
													{@const cellTzBadge = rideTimezoneBadge(ride)}
													<a
														href={rideCalendarHref(ride)}
														target="_blank"
														rel="noopener noreferrer"
														style={config.difficultyColors ? `border-left-color:${c}` : ''}
													>
														<strong class="day-ride-time">{formatRideShortTime(ride)}</strong>
														{#if cellTzBadge}
															<span class="cal-tz-badge">{cellTzBadge}</span>
														{/if}
														{rideTitle(ride)}
													</a>
												{/each}
											</div>
											{#if day.items.length > 2}
												<button
													class="more"
													type="button"
													aria-label={`Show ${day.items.length - 2} more rides on ${day.date.toLocaleDateString()}`}
													onclick={(event) => openDayModal(day, event.currentTarget)}
												>
													+{day.items.length - 2} more
												</button>
											{/if}
										</div>
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<div class="map-wrap">
				<DirectoryMapExplorer
					variant="widget"
					cluster={true}
					regionLabel="Ride directory map"
					items={widgetMapItems}
					itemNounSingular="ride"
					itemNounPlural="rides"
					canvasClass="map-canvas"
					footerHint={`${filteredRides.length} listing${filteredRides.length === 1 ? '' : 's'} matching current filters`}
				/>
			</div>
		{/if}
	</main>

	<footer>
		<a href="https://3fp.org" target="_blank" rel="noopener noreferrer">
			<IconBike class="h-3.5 w-3.5" />
			Powered by 3fp.org
		</a>
	</footer>

	<!-- ── Day modal ── -->
	<dialog
		bind:this={dayDialog}
		class="modal-backdrop"
		aria-labelledby={dayModal.open ? 'day-modal-title' : undefined}
		onclick={handleBackdropClick}
		onclose={handleDayModalClose}
	>
		{#if dayModal.open}
			<div class="modal">
				<div class="modal-head">
					<h3 id="day-modal-title">{dayModal.dateLabel}</h3>
					<button
						bind:this={dayModalCloseButton}
						type="button"
						onclick={closeDayModal}
						class="modal-close"
						aria-label="Close ride details"
					>
						<IconX class="h-4 w-4" />
					</button>
				</div>
				<div class="modal-list">
					{#each dayModal.rides as ride}
						{@const c = difficultyColor(primaryDifficulty(ride))}
						{@const modalTzBadge = rideTimezoneBadge(ride)}
						<a
							href={rideCalendarHref(ride)}
							target="_blank"
							rel="noopener noreferrer"
							class="modal-ride"
							style={config.difficultyColors ? `border-left-color:${c}` : ''}
						>
							<strong>{rideTitle(ride)}</strong>
							<small class="modal-ride-meta">
								<span>{formatNext(ride)}</span>
								{#if modalTzBadge}
									<span class="tz-badge">{modalTzBadge}</span>
								{/if}
							</small>
						</a>
					{/each}
				</div>
			</div>
		{/if}
	</dialog>
</div>

<style>
	/* ════════════════════════════════════════════
	   CSS TOKENS
	════════════════════════════════════════════ */
	.ride-widget-shell {
		color-scheme: light;
		/* Light theme defaults */
		--widget-bg: #f6f8fc;
		--widget-surface: #ffffff;
		--widget-surface-alt: #eef2f8;
		--widget-surface-glass: rgba(255, 255, 255, 0.7);
		--widget-text: #0c1526;
		--widget-text-muted: #5a6a85;
		--widget-line: #dde3ef;
		--widget-control-line: #64748b;
		--widget-accent: #155e75;
		--widget-accent-2: #7c3aed;
		--widget-accent-soft: rgba(14, 116, 144, 0.1);
		--widget-accent-soft-2: rgba(124, 58, 237, 0.08);
		--widget-radius: 0.875rem;
		--widget-radius-sm: 0.55rem;
		--widget-shadow: 0 2px 12px rgba(0, 0, 0, 0.07), 0 1px 3px rgba(0, 0, 0, 0.05);
		--widget-shadow-hover: 0 6px 24px rgba(0, 0, 0, 0.1), 0 2px 8px rgba(0, 0, 0, 0.06);

		font-family:
			'Inter',
			ui-sans-serif,
			system-ui,
			-apple-system,
			'Segoe UI',
			sans-serif;
		display: flex;
		min-height: 100dvh;
		flex-direction: column;
		gap: 0.85rem;
		padding: 0.9rem;
		background: var(--widget-bg);
		background-image:
			radial-gradient(circle at 0% 0%, var(--widget-accent-soft) 0%, transparent 50%),
			radial-gradient(circle at 100% 100%, var(--widget-accent-soft-2) 0%, transparent 50%);
		color: var(--widget-text);
	}

	.ride-widget-shell.theme-dark {
		color-scheme: dark;
		--widget-bg: #07101e;
		--widget-surface: #0f1d30;
		--widget-surface-alt: #162438;
		--widget-surface-glass: rgba(15, 29, 48, 0.8);
		--widget-text: #e0e8f5;
		--widget-text-muted: #96aac6;
		--widget-line: #1e344f;
		--widget-control-line: #647fa3;
		--widget-accent: #22d3ee;
		--widget-accent-2: #a78bfa;
		--widget-accent-soft: rgba(34, 211, 238, 0.12);
		--widget-accent-soft-2: rgba(167, 139, 250, 0.1);
		--widget-shadow: 0 2px 12px rgba(0, 0, 0, 0.3), 0 1px 4px rgba(0, 0, 0, 0.2);
		--widget-shadow-hover: 0 6px 24px rgba(0, 0, 0, 0.4), 0 2px 10px rgba(0, 0, 0, 0.25);
	}

	.ride-widget-shell.density-compact {
		padding: 0.6rem;
		gap: 0.6rem;
	}

	/* ════════════════════════════════════════════
	   HEADER & TABS
	════════════════════════════════════════════ */
	.widget-shell-header {
		display: flex;
		flex-direction: column;
		gap: inherit;
	}

	.widget-header {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		align-items: center;
		justify-content: space-between;
	}

	.widget-subtle {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		margin: 0;
		font-size: 0.76rem;
		color: var(--widget-text-muted);
	}
	.widget-subtle-dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--widget-accent);
		flex-shrink: 0;
		animation: pulse-dot 2.5s ease-in-out infinite;
	}
	@keyframes pulse-dot {
		0%,
		100% {
			opacity: 1;
			transform: scale(1);
		}
		50% {
			opacity: 0.5;
			transform: scale(0.75);
		}
	}

	.widget-tabs-wrap {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.widget-tabs {
		display: inline-flex;
		align-items: center;
		gap: 0.18rem;
		background: var(--widget-surface);
		border: 1px solid var(--widget-control-line);
		border-radius: 999px;
		padding: 0.22rem;
	}

	.widget-tabs button {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		border: 1px solid var(--widget-control-line);
		background: transparent;
		color: var(--widget-text-muted);
		padding: 0.3rem 0.65rem;
		border-radius: 999px;
		font-size: 0.8rem;
		font-weight: 600;
		cursor: pointer;
		transition:
			background 160ms ease,
			border-color 160ms ease,
			color 160ms ease,
			box-shadow 160ms ease;
	}
	.widget-tabs button:hover {
		color: var(--widget-text);
		background: var(--widget-surface-alt);
	}
	.widget-tabs button.active {
		background: var(--widget-accent);
		border-color: var(--widget-accent);
		color: #fff;
		box-shadow: 0 1px 6px rgba(0, 0, 0, 0.18);
	}
	.theme-dark .widget-tabs button.active {
		color: #07101e;
	}

	.add-event-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		background: var(--widget-surface);
		border: 1.5px dashed var(--widget-accent);
		color: var(--widget-accent);
		padding: 0.3rem 0.75rem;
		border-radius: 999px;
		font-size: 0.8rem;
		font-weight: 600;
		text-decoration: none;
		transition:
			background 160ms ease,
			border-style 160ms ease;
	}
	.add-event-btn:hover {
		background: var(--widget-accent-soft);
		border-style: solid;
	}

	/* ════════════════════════════════════════════
	   LEGEND
	════════════════════════════════════════════ */
	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: 0.35rem;
		align-items: center;
	}
	.legend-chip {
		display: inline-flex;
		align-items: center;
		gap: 0.32rem;
		font-size: 0.7rem;
		font-weight: 500;
		padding: 0.22rem 0.55rem;
		background: var(--widget-surface);
		border: 1px solid var(--widget-control-line);
		border-radius: 999px;
		color: var(--widget-text-muted);
		cursor: pointer;
		transition:
			border-color 140ms ease,
			background 140ms ease,
			color 140ms ease;
	}
	.legend-chip.active {
		border-color: var(--widget-accent);
		background: var(--widget-accent-soft);
		color: var(--widget-accent);
	}
	.legend i {
		display: inline-block;
		width: 7px;
		height: 7px;
		border-radius: 50%;
		flex-shrink: 0;
	}

	/* ════════════════════════════════════════════
	   FILTERS
	════════════════════════════════════════════ */
	.widget-filters {
		display: grid;
		grid-template-columns: minmax(0, 2fr) minmax(10rem, 1fr) minmax(12rem, 1fr);
		gap: 0.5rem;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 0.28rem;
	}
	.field span,
	.field > label {
		font-size: 0.66rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.1em;
		color: var(--widget-text-muted);
		padding-left: 0.1rem;
	}
	.field input,
	.field select {
		width: 100%;
		padding: 0.46rem 0.6rem;
		background: var(--widget-surface);
		border: 1px solid var(--widget-control-line);
		border-radius: var(--widget-radius-sm);
		font-size: 0.84rem;
		color: var(--widget-text);
		transition:
			border-color 140ms ease,
			box-shadow 140ms ease;
	}
	@media (pointer: coarse) {
		.field input,
		.field select {
			font-size: max(16px, 1rem);
			min-height: 2.75rem;
		}
		.search-input-wrap {
			min-height: 2.75rem;
			padding-right: 0.15rem;
		}
	}
	.field input:focus,
	.field select:focus {
		outline: 2px solid var(--widget-accent);
		outline-offset: -1px;
		border-color: var(--widget-accent);
		box-shadow: 0 0 0 2px var(--widget-accent-soft);
	}

	.search-input-wrap {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		background: var(--widget-surface);
		border: 1px solid var(--widget-control-line);
		border-radius: var(--widget-radius-sm);
		padding: 0 0.6rem;
		transition:
			border-color 140ms ease,
			box-shadow 140ms ease;
	}
	.search-input-wrap:focus-within {
		outline: 2px solid var(--widget-accent);
		outline-offset: -1px;
		border-color: var(--widget-accent);
		box-shadow: 0 0 0 2px var(--widget-accent-soft);
	}
	.field.search .search-input-wrap input {
		flex: 1;
		min-width: 0;
		border: 0;
		background: transparent;
		padding: 0.46rem 0;
		color: var(--widget-text);
	}
	.field.search .search-input-wrap input:focus {
		outline: none;
	}
	.search-icon {
		flex-shrink: 0;
		color: var(--widget-text-muted);
	}
	.search-clear {
		flex-shrink: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: var(--widget-text-muted);
		background: none;
		border: none;
		padding: 0;
		cursor: pointer;
		border-radius: 50%;
		transition: color 120ms;
	}
	.search-clear:hover {
		color: var(--widget-text);
	}

	/* ════════════════════════════════════════════
	   RIDE LIST & CARDS
	════════════════════════════════════════════ */
	.ride-widget-shell :is(button, a[href], [tabindex='-1']):focus-visible {
		outline: 2px solid var(--widget-accent);
		outline-offset: 2px;
	}

	.widget-notice {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.65rem;
		padding: 0.7rem 0.85rem;
		margin-bottom: 0.65rem;
		border-radius: var(--widget-radius-sm);
		background: var(--widget-surface);
		border: 1px solid color-mix(in oklab, var(--widget-accent) 45%, var(--widget-line));
		border-left: 3px solid var(--widget-accent);
		color: var(--widget-text);
		font-size: 0.82rem;
		line-height: 1.45;
	}
	.widget-notice-content {
		display: flex;
		flex: 1 1 16rem;
		flex-direction: column;
		gap: 0.15rem;
		min-width: 0;
	}
	.widget-notice-content strong {
		font-size: 0.84rem;
		font-weight: 700;
	}
	.widget-notice-cta {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		padding: 0.35rem 0.85rem;
		border-radius: 999px;
		background: var(--widget-accent);
		color: #fff;
		font-size: 0.78rem;
		font-weight: 600;
		text-decoration: none;
		white-space: nowrap;
		transition: opacity 140ms ease;
	}
	.theme-dark .widget-notice-cta {
		color: #07101e;
	}
	.widget-notice-cta:hover {
		opacity: 0.9;
	}
	.widget-body {
		flex: 1;
		min-height: 1px;
		scroll-margin-top: 0.75rem;
	}
	.widget-body:focus:not(:focus-visible) {
		outline: none;
	}
	.widget-body:focus-visible {
		outline: 2px solid var(--widget-accent);
		outline-offset: 2px;
	}
	.ride-grid {
		display: grid;
		grid-template-columns: repeat(1, minmax(0, 1fr));
		gap: 0.55rem;
	}

	.ride-card {
		display: grid;
		grid-template-columns: 76px 108px minmax(0, 1fr);
		gap: 0.65rem;
		align-items: stretch;
		padding: 0.75rem;
		background: var(--widget-surface);
		border: 1px solid var(--widget-line);
		border-radius: var(--widget-radius);
		text-decoration: none;
		color: inherit;
		box-shadow: var(--widget-shadow);
		transition:
			transform 200ms ease,
			box-shadow 200ms ease,
			border-color 200ms ease;
		position: relative;
		overflow: hidden;
	}
	.ride-card.no-image {
		grid-template-columns: 76px minmax(0, 1fr);
	}
	.ride-card::before {
		content: '';
		position: absolute;
		inset: 0 auto 0 0;
		width: 4px;
		background: var(--widget-line);
		border-radius: var(--widget-radius) 0 0 var(--widget-radius);
		transition: background 200ms ease;
	}
	.ride-card[style*='--diff-color']::before {
		background: var(--diff-color);
	}
	.ride-card:hover {
		transform: translateY(-2px);
		box-shadow: var(--widget-shadow-hover);
		border-color: color-mix(in oklab, var(--widget-accent) 35%, var(--widget-line));
	}

	.date-block {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.15rem;
		background: var(--widget-surface-alt);
		border: 1px solid var(--widget-line);
		border-radius: 0.65rem;
		padding: 0.4rem 0.3rem;
		transition: background 200ms ease;
	}
	.ride-card[style*='--diff-color'] .date-block {
		background: color-mix(in oklab, var(--diff-color) 10%, var(--widget-surface-alt));
		border-color: color-mix(in oklab, var(--diff-color) 25%, var(--widget-line));
	}
	.date-block strong {
		font-size: 0.62rem;
		letter-spacing: 0.1em;
		color: var(--widget-text-muted);
		text-transform: uppercase;
	}
	.date-block span {
		font-size: 1.3rem;
		font-weight: 800;
		line-height: 1;
		color: var(--widget-text);
	}
	.date-block small {
		font-size: 0.6rem;
		color: var(--widget-text-muted);
		text-align: center;
	}
	.tz-badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-size: 0.56rem !important;
		font-weight: 700 !important;
		line-height: 1 !important;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		padding: 0.14rem 0.35rem;
		border-radius: 999px;
		background: var(--widget-accent-soft);
		border: 1px solid color-mix(in oklab, var(--widget-accent) 30%, var(--widget-line));
		color: var(--widget-accent) !important;
		white-space: nowrap;
	}
	.cal-tz-badge {
		display: inline-block;
		font-size: 0.54rem;
		font-weight: 700;
		line-height: 1;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		padding: 0.08rem 0.25rem;
		margin: 0 0.15rem;
		border-radius: 0.25rem;
		background: var(--widget-accent-soft);
		color: var(--widget-accent);
		vertical-align: baseline;
	}
	.day-ride-time {
		font-weight: 700;
		font-variant-numeric: tabular-nums;
	}
	.modal-ride-meta {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.35rem;
	}

	.ride-image {
		width: 100%;
		height: 100%;
		min-height: 88px;
		object-fit: cover;
		border-radius: 0.6rem;
		border: 1px solid var(--widget-line);
	}

	.ride-main {
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		justify-content: center;
	}
	.ride-card-head h2 {
		margin: 0;
		font-size: 0.95rem;
		font-weight: 700;
		line-height: 1.25;
		color: var(--widget-text);
	}
	.ride-summary {
		margin: 0;
		font-size: 0.82rem;
		color: var(--widget-text-muted);
		line-height: 1.4;
		display: -webkit-box;
		line-clamp: 2;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.ride-card-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
		align-items: center;
		margin-top: auto;
		min-width: 0;
		max-width: 100%;
	}
	.ride-location {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		font-size: 0.76rem;
		color: var(--widget-text-muted);
		flex: 1;
		min-width: 0;
	}
	.ride-location span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.chip {
		display: inline-block;
		box-sizing: border-box;
		max-width: 100%;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		font-size: 0.68rem;
		font-weight: 600;
		padding: 0.18rem 0.5rem;
		background: var(--widget-accent-soft);
		border: 1px solid color-mix(in oklab, var(--widget-accent) 25%, var(--widget-line));
		border-radius: 999px;
		color: var(--widget-accent);
		white-space: nowrap;
	}

	/* ── Pagination ── */
	.pagination {
		margin-top: 0.9rem;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
	}
	.pagination button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		border: 1px solid var(--widget-control-line);
		background: var(--widget-surface);
		border-radius: 50%;
		color: var(--widget-text-muted);
		cursor: pointer;
		transition:
			background 140ms,
			border-color 140ms,
			color 140ms;
	}
	.pagination button:hover:not(:disabled):not([aria-disabled='true']) {
		border-color: var(--widget-accent);
		color: var(--widget-accent);
	}
	.pagination button:disabled,
	.pagination button[aria-disabled='true'] {
		opacity: 0.4;
		cursor: not-allowed;
	}
	.pagination span {
		font-size: 0.75rem;
		color: var(--widget-text-muted);
		min-width: 3rem;
		text-align: center;
	}

	/* ── Empty state ── */
	.empty-icon {
		width: 3.5rem;
		height: 3.5rem;
		border-radius: 50%;
		background: var(--widget-surface-alt);
		display: flex;
		align-items: center;
		justify-content: center;
		animation: empty-pulse 2.8s ease-in-out infinite;
	}
	@keyframes empty-pulse {
		0%,
		100% {
			transform: scale(1);
			opacity: 0.8;
		}
		50% {
			transform: scale(1.06);
			opacity: 1;
		}
	}
	.app-empty-state p {
		margin: 0;
		font-size: 0.88rem;
		font-weight: 500;
	}
	.empty-clear {
		margin-top: 0.25rem;
		font-size: 0.78rem;
		color: var(--widget-accent);
		background: var(--widget-accent-soft);
		border: 1px solid var(--widget-accent);
		border-radius: 999px;
		padding: 0.3rem 0.8rem;
		cursor: pointer;
		transition: background 140ms;
	}
	.empty-clear:hover {
		background: color-mix(in oklab, var(--widget-accent) 18%, transparent);
	}

	/* ════════════════════════════════════════════
	   CALENDAR
	════════════════════════════════════════════ */
	.calendar-wrap {
		container-type: inline-size;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		scroll-margin-top: 0.75rem;
	}
	.calendar-wrap:focus:not(:focus-visible) {
		outline: none;
	}
	.calendar-agenda {
		display: none;
	}

	@media (max-width: 599px), (max-width: 37.4375rem) {
		.calendar-wrap .calendar-table {
			display: none;
		}

		.calendar-agenda {
			display: block;
		}

		.calendar-wrap .calendar-head {
			flex-wrap: wrap;
		}

		.calendar-agenda .day-rides a {
			padding: 0.5rem;
			font-size: 0.875rem;
			white-space: normal;
		}
	}

	@container (max-width: 35.625rem) {
		.ride-widget-shell .calendar-table {
			display: none;
		}

		.ride-widget-shell .calendar-agenda {
			display: block;
		}

		.ride-widget-shell .calendar-head {
			flex-wrap: wrap;
		}

		.ride-widget-shell .calendar-nav button {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.ride-widget-shell .calendar-agenda .day-rides a {
			padding: 0.5rem;
			font-size: 0.875rem;
			white-space: normal;
		}
	}

	table.calendar-table {
		width: 100%;
		table-layout: fixed;
		border-collapse: separate;
		border-spacing: 0.28rem;
	}
	.calendar-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0 0.1rem;
	}
	.calendar-head-title {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}
	.calendar-summary-badge {
		display: inline-flex;
		align-items: center;
		padding: 0.15rem 0.55rem;
		font-size: 0.72rem;
		font-weight: 500;
		color: var(--widget-text-muted);
		background: var(--widget-surface);
		border: 1px solid var(--widget-line);
		border-radius: 999px;
	}
	.calendar-head h2 {
		margin: 0;
		font-size: 1rem;
		font-weight: 700;
		color: var(--widget-text);
	}
	.calendar-nav {
		display: inline-flex;
		align-items: center;
		gap: 0.2rem;
		background: var(--widget-surface);
		border: 1px solid var(--widget-control-line);
		border-radius: 999px;
		padding: 0.2rem;
	}
	.calendar-nav button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		border: 1px solid var(--widget-control-line);
		background: transparent;
		color: var(--widget-text-muted);
		padding: 0.25rem 0.45rem;
		border-radius: 999px;
		font-size: 0.78rem;
		font-weight: 600;
		cursor: pointer;
		transition:
			background 140ms,
			color 140ms;
	}
	.calendar-nav button:hover {
		background: var(--widget-surface-alt);
		color: var(--widget-text);
	}

	table.calendar-table thead th {
		font-size: 0.65rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--widget-text-muted);
		text-align: center;
		padding: 0.18rem 0;
	}

	td.day-cell {
		padding: 0;
		vertical-align: top;
		text-align: left;
		background: var(--widget-surface);
		border: 1px solid var(--widget-line);
		border-radius: 0.6rem;
		transition: border-color 140ms;
	}
	td.day-cell.today {
		border-color: var(--widget-accent);
		background: var(--widget-accent-soft);
	}
	td.day-cell.out {
		background: var(--widget-bg);
		border-style: dashed;
	}
	.day-cell-inner {
		height: 128px;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		padding: 0.35rem;
		overflow: hidden;
		min-width: 0;
	}

	.day-number {
		font-size: 0.7rem;
		font-weight: 700;
		color: var(--widget-text-muted);
		margin-bottom: 0.2rem;
		flex-shrink: 0;
	}
	.day-number.today-num {
		color: var(--widget-accent);
	}

	.day-rides {
		display: flex;
		flex-direction: column;
		gap: 0.17rem;
		flex: 1;
		min-height: 0;
		overflow: hidden;
	}
	.day-rides a {
		min-width: 0;
		font-size: 0.66rem;
		line-height: 1.25;
		color: var(--widget-text);
		text-decoration: none;
		padding: 0.12rem 0.25rem;
		background: var(--widget-surface-alt);
		border-radius: 0.3rem;
		border-left: 3px solid var(--widget-line);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		transition: background 130ms;
	}
	.day-rides a:hover {
		background: color-mix(in oklab, var(--widget-accent) 10%, var(--widget-surface-alt));
	}
	.more {
		font-size: 0.63rem;
		font-weight: 600;
		color: var(--widget-accent);
		background: var(--widget-accent-soft);
		border: 1px solid var(--widget-accent);
		padding: 0.15rem 0.3rem;
		text-align: left;
		cursor: pointer;
		margin-top: 0.15rem;
		line-height: 1;
		border-radius: 0.3rem;
		width: 100%;
		flex-shrink: 0;
		transition: background 130ms;
	}
	.more:hover {
		background: color-mix(in oklab, var(--widget-accent) 18%, transparent);
	}

	/* ════════════════════════════════════════════
	   MAP
	════════════════════════════════════════════ */
	.map-wrap {
		background: var(--widget-surface);
		border: 2px solid var(--widget-line);
		border-radius: 0;
		overflow: clip;
	}
	.map-wrap :global(.map-canvas) {
		height: clamp(320px, 55vh, 560px);
		width: 100%;
	}

	/* ════════════════════════════════════════════
	   FOOTER
	════════════════════════════════════════════ */
	footer {
		display: flex;
		justify-content: flex-end;
		margin-top: auto;
	}
	footer a {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		font-size: 0.7rem;
		font-weight: 600;
		color: var(--widget-text-muted);
		text-decoration: none;
		padding: 0.2rem 0.5rem;
		border-radius: 999px;
		transition:
			color 140ms,
			background 140ms;
	}
	footer a:hover {
		color: var(--widget-accent);
		background: var(--widget-accent-soft);
	}

	/* ════════════════════════════════════════════
	   MODAL
	════════════════════════════════════════════ */
	.modal-backdrop {
		position: fixed;
		inset: 0;
		width: 100%;
		max-width: none;
		height: 100%;
		max-height: none;
		margin: auto;
		border: 0;
		background: transparent;
		display: none;
		padding: 1rem;
		overflow: hidden;
	}
	.modal-backdrop[open] {
		display: flex;
		align-items: center;
		justify-content: center;
	}
	.modal-backdrop:not([open]) {
		pointer-events: none;
	}
	.modal-backdrop::backdrop {
		background: rgba(2, 8, 23, 0.55);
		backdrop-filter: blur(4px);
		-webkit-backdrop-filter: blur(4px);
	}
	.modal {
		width: min(620px, 100%);
		max-height: min(80vh, calc(100dvh - 1rem));
		overflow: auto;
		background: var(--widget-surface);
		border: 1px solid var(--widget-line);
		border-radius: 1.1rem;
		box-shadow:
			0 24px 64px rgba(0, 0, 0, 0.3),
			0 8px 24px rgba(0, 0, 0, 0.2);
	}
	@media (max-height: 420px) {
		.modal-backdrop {
			padding: 0.5rem;
		}
		.modal {
			max-height: calc(100dvh - 1rem);
		}
	}
	.modal-head {
		position: sticky;
		top: 0;
		z-index: 1;
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 0.8rem 1rem;
		border-bottom: 1px solid var(--widget-line);
		background: var(--widget-surface-glass);
		backdrop-filter: blur(8px);
		-webkit-backdrop-filter: blur(8px);
	}
	.modal-head h3 {
		margin: 0;
		font-size: 0.92rem;
		font-weight: 700;
	}
	.modal-close {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 1.8rem;
		height: 1.8rem;
		border: 1px solid var(--widget-control-line);
		background: var(--widget-surface-alt);
		border-radius: 50%;
		cursor: pointer;
		color: var(--widget-text-muted);
		transition:
			background 130ms,
			color 130ms;
	}
	.modal-close:hover {
		background: var(--widget-accent-soft);
		color: var(--widget-accent);
	}
	.modal-list {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
		padding: 0.9rem 1rem;
	}
	.modal-ride {
		display: flex;
		flex-direction: column;
		gap: 0.18rem;
		text-decoration: none;
		color: inherit;
		padding: 0.65rem 0.75rem;
		border: 1px solid var(--widget-line);
		border-left: 3px solid var(--widget-line);
		border-radius: 0.6rem;
		background: var(--widget-surface-alt);
		transition:
			transform 140ms ease,
			box-shadow 140ms ease,
			border-color 140ms;
	}
	.modal-ride:hover {
		transform: translateX(2px);
		border-left-color: var(--widget-accent);
	}
	.modal-ride strong {
		font-size: 0.88rem;
		font-weight: 700;
	}
	.modal-ride small {
		font-size: 0.75rem;
		color: var(--widget-text-muted);
	}

	/* ════════════════════════════════════════════
	   RESPONSIVE
	════════════════════════════════════════════ */
	@media (max-width: 920px) {
		.widget-filters {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}

	@media (max-width: 760px) {
		.widget-filters {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.ride-card {
			grid-template-columns: 70px minmax(0, 1fr);
		}
		.ride-card.has-image .ride-image {
			display: none;
		}
		.day-cell-inner {
			height: 110px;
		}
	}

	@media (max-width: 640px) {
		.widget-filters {
			grid-template-columns: repeat(1, minmax(0, 1fr));
		}
		table.calendar-table {
			border-spacing: 0.18rem;
		}
		.day-cell-inner {
			height: 96px;
		}
		.day-rides a {
			font-size: 0.6rem;
		}
	}

	@media (pointer: coarse) {
		.widget-tabs button,
		.add-event-btn,
		button.legend-chip,
		.search-clear,
		.pagination button,
		.empty-clear,
		.calendar-nav button,
		footer a,
		.modal .modal-close {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.day-cell-inner {
			height: auto;
			min-height: 8rem;
		}

		table.calendar-table .day-rides a {
			min-height: 2.75rem;
			min-width: 0;
			padding: 0.9rem 0.3rem;
		}

		table.calendar-table .more {
			display: inline-flex;
			align-items: center;
			min-width: 2.75rem;
			min-height: 2.75rem;
			padding: 0.5rem 0.35rem;
		}
	}
</style>
