<script>
	import { onMount, tick } from 'svelte';
	import { slide } from 'svelte/transition';
	import FullBleedShell from '#lib/components/layout/FullBleedShell.svelte';
	import {
		formatEventTime,
		getCachedDateTimeFormat,
		getTimezoneBadge,
		getViewerTimezone,
		parseCalendarDate,
		toEventDateKey
	} from '#lib/calendar/monthGrid';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconHeartHandshake from '@lucide/svelte/icons/heart-handshake';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconBuilding2 from '@lucide/svelte/icons/building-complex';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import {
		isThreeFeetPleaseGroup,
		THREE_FEET_PLEASE_PUBLIC_HOST_HREF
	} from '#lib/microsites/threeFeetPlease.js';

	const { data } = $props();

	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	/**
	 * @param {string} url
	 */
	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	let searchTerm = $state('');
	/** @type {HTMLInputElement | null} */
	let searchInputEl = $state(null);
	let viewerTimezone = $state('UTC');

	async function clearSearch() {
		searchTerm = '';
		await tick();
		if (searchInputEl?.isConnected) {
			searchInputEl.focus({ preventScroll: true });
		}
	}

	onMount(() => {
		viewerTimezone = getViewerTimezone('UTC') || 'UTC';
	});

	const groups = $derived((data?.groups ?? []).filter((group) => group && group.events?.length));

	const filteredGroups = $derived(
		groups.filter((group) => {
			if (!searchTerm) return true;
			const lowerSearch = searchTerm.toLowerCase();
			const nameMatch = group.name?.toLowerCase().includes(lowerSearch);
			const taglineMatch = group.tagline?.toLowerCase().includes(lowerSearch);
			const cityMatch = group.city?.toLowerCase().includes(lowerSearch);
			const stateMatch = group.state_region?.toLowerCase().includes(lowerSearch);
			return nameMatch || taglineMatch || cityMatch || stateMatch;
		})
	);

	const totalEvents = $derived(
		filteredGroups.reduce((sum, g) => sum + (g.total_event_count ?? g.events?.length ?? 0), 0)
	);
	const totalGroupEvents = $derived(
		groups.reduce((sum, g) => sum + (g.total_event_count ?? g.events?.length ?? 0), 0)
	);
	const normalizedSearchTerm = $derived(searchTerm.trim().toLowerCase());
	const volunteerGroupsStatusMessage = $derived.by(() => {
		const trimmed = searchTerm.trim();
		if (filteredGroups.length === 0) {
			return trimmed
				? `0 groups matching "${trimmed}". No groups match "${trimmed}".`
				: '0 groups. No upcoming volunteer events yet.';
		}
		const groupLabel = `${filteredGroups.length} ${filteredGroups.length === 1 ? 'group' : 'groups'}`;
		const eventLabel = `${totalEvents} upcoming ${totalEvents === 1 ? 'event' : 'events'}`;
		return trimmed
			? `${groupLabel} matching "${trimmed}" · ${eventLabel}`
			: `${groupLabel} · ${eventLabel}`;
	});

	function parseDate(value) {
		return parseCalendarDate(value);
	}

	function eventDateRange(event) {
		const start = parseDate(event?.event_start);
		const end = parseDate(event?.event_end);
		if (!start) return 'Date TBA';
		const df = getCachedDateTimeFormat(event?.timezone, { dateStyle: 'medium' }, 'en-US');
		if (
			!end ||
			end.getTime() === start.getTime() ||
			toEventDateKey(start, event?.timezone) === toEventDateKey(end, event?.timezone)
		) {
			return df.format(start);
		}
		return `${df.format(start)} – ${df.format(end)}`;
	}

	function eventTimeRange(event) {
		const start = parseDate(event?.event_start);
		const end = parseDate(event?.event_end);
		if (!start) return '';
		const startTime = formatEventTime(start, event?.timezone);
		if (!end || end.getTime() === start.getTime()) {
			return startTime;
		}
		return `${startTime} – ${formatEventTime(end, event?.timezone)}`;
	}

	function eventTimezoneBadge(event) {
		return getTimezoneBadge(event?.event_start, event?.timezone, viewerTimezone);
	}

	function locationLabel(group) {
		if (!group) return '';
		return [group.city, group.state_region, group.country]
			.map((part) => (part || '').trim())
			.filter(Boolean)
			.join(', ');
	}

	function groupInitials(name) {
		if (!name) return '?';
		return name
			.split(/\s+/)
			.slice(0, 2)
			.map((w) => w[0]?.toUpperCase() ?? '')
			.join('');
	}

	function isGroupPublished(group) {
		return Boolean(group && group.is_published !== false);
	}

	function groupHeadingHref(group) {
		if (!group) return '';
		if (isThreeFeetPleaseGroup(group)) return THREE_FEET_PLEASE_PUBLIC_HOST_HREF;
		return isGroupPublished(group) && group.slug ? `/volunteer/groups/${group.slug}` : '';
	}

	function groupProfileHref(group) {
		if (!group) return '';
		if (isThreeFeetPleaseGroup(group)) return THREE_FEET_PLEASE_PUBLIC_HOST_HREF;
		return isGroupPublished(group) && group.slug ? `/groups/${group.slug}` : '';
	}

	function groupAllEventsHref(group) {
		if (!group) return '';
		if (isThreeFeetPleaseGroup(group)) {
			return group.id ? `/volunteer?hostGroupId=${encodeURIComponent(String(group.id))}` : '';
		}
		return isGroupPublished(group) && group.slug ? `/volunteer/groups/${group.slug}` : '';
	}
</script>

<svelte:head>
	<title>Volunteer Opportunities by Group</title>
</svelte:head>

<FullBleedShell class="text-surface-50">
	<!-- HERO -->
	<section class="@container" aria-labelledby="groups-volunteer-heading">
		<div
			class="grid grid-cols-1 {groups.length > 0
				? '@[52rem]:grid-cols-[minmax(0,1.2fr)_minmax(0,0.85fr)]'
				: ''}"
		>
			<!-- Left: Lemon field -->
			<div
				class="bg-primary-500 text-surface-950 flex min-w-0 flex-col justify-between gap-10 px-6 pt-10 pb-12 sm:px-10 lg:px-14 lg:pt-14 lg:pb-16"
			>
				<div class="flex flex-wrap items-center gap-2">
					<span
						class="bg-tertiary-500 text-surface-950 inline-flex items-center gap-1.5 px-3 py-1 text-xs font-black tracking-[0.2em] uppercase"
					>
						<IconUsers class="h-3.5 w-3.5" />
						By Group
					</span>
					<span
						class="bg-surface-950 text-primary-500 px-3 py-1 text-xs font-black tracking-[0.2em] uppercase"
					>
						Organizers
					</span>
					<span
						class="border-surface-950 text-surface-950 border-2 px-3 py-0.5 text-xs font-black tracking-[0.2em] uppercase"
					>
						Community
					</span>
				</div>

				<div class="flex min-w-0 flex-col gap-5">
					<h1
						id="groups-volunteer-heading"
						class="text-surface-950! m-0 min-w-0 text-[clamp(2.4rem,7.2vw,6.75rem)] leading-[0.86] font-black tracking-[-0.04em] text-balance wrap-anywhere uppercase italic"
					>
						Volunteer <span class="text-secondary-500">by Group.</span>
					</h1>
					<p class="m-0 max-w-xl text-lg leading-snug font-medium text-balance sm:text-2xl">
						{#if groups.length > 0}
							Discover upcoming ways to pitch in with local organizers. Each group below is hosting
							volunteer events—join one or explore everything they have planned.
						{:else}
							Local organizers post group volunteer shifts here as events are scheduled. Pitch in
							through ongoing roles on Get Involved or browse riding groups below.
						{/if}
					</p>
				</div>

				<!-- Stat strip -->
				{#if groups.length > 0}
					<div class="@container">
						<div
							class="border-surface-950 grid grid-cols-1 gap-6 border-t-[3px] pt-6 @[22rem]:grid-cols-2"
						>
							<div class="flex min-w-0 flex-col gap-1">
								<span class="flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase">
									<IconUsers class="h-4 w-4 shrink-0" />
									Active Groups
								</span>
								<span class="text-5xl leading-none font-black italic tabular-nums sm:text-6xl">
									{groups.length}
								</span>
							</div>
							<div
								class="border-surface-950 flex min-w-0 flex-col gap-1 border-t-[3px] pt-4 @[22rem]:border-t-0 @[22rem]:border-l-[3px] @[22rem]:pt-0 @[22rem]:pl-6"
							>
								<span class="flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase">
									<IconCalendar class="h-4 w-4 shrink-0" />
									Upcoming Events
								</span>
								<span
									class="text-secondary-500 text-5xl leading-none font-black italic tabular-nums sm:text-6xl"
								>
									{totalGroupEvents}
								</span>
							</div>
						</div>
					</div>
				{/if}
			</div>

			<!-- Right: Violet search field -->
			{#if groups.length > 0}
				<div
					class="bg-secondary-500 text-surface-50 relative flex min-w-0 flex-col justify-between gap-6 px-6 py-8 sm:px-10 lg:px-12 lg:py-12"
				>
					<div class="flex flex-col gap-4">
						<p
							class="text-primary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
						>
							<IconSearch class="h-4 w-4 shrink-0" />
							Find a group
						</p>

						<label for="search-groups" class="sr-only">Search groups by name or location</label>
						<div class="border-surface-950 bg-surface-950 relative flex items-center border-[3px]">
							<IconSearch class="text-primary-500 pointer-events-none ml-4 h-5 w-5 shrink-0" />
							<input
								id="search-groups"
								bind:this={searchInputEl}
								type="search"
								bind:value={searchTerm}
								placeholder="Search by group name or location…"
								class="bg-surface-950 text-surface-50 placeholder:text-surface-400 focus-visible:outline-primary-500 w-full border-0 py-4 pr-4 pl-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
							/>
						</div>

						<div
							class="text-primary-500 text-xs font-black tracking-[0.2em] uppercase tabular-nums"
						>
							{#if searchTerm}
								<p class="m-0">
									{filteredGroups.length} group{filteredGroups.length === 1 ? '' : 's'} matching "{searchTerm}"
								</p>
							{:else}
								<p class="m-0">
									{groups.length} group{groups.length === 1 ? '' : 's'} · {totalGroupEvents} upcoming
									event{totalGroupEvents === 1 ? '' : 's'}
								</p>
							{/if}
						</div>
					</div>

					<!-- 3-foot ruler motif -->
					<div class="border-surface-950 grid grid-cols-3 border-t-[3px] pt-2" aria-hidden="true">
						{#each ['0', '1 ft', '2 ft'] as mark, i (mark)}
							<div class="border-surface-950 relative h-10 border-l-[3px] first:border-l-0">
								<span
									class="absolute inset-x-0 top-0 h-3 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_2px,transparent_2px_calc(100%/8))]"
								></span>
								<span
									class="text-primary-500 absolute bottom-0 left-2 text-xs font-black uppercase"
								>
									{mark}
								</span>
								{#if i === 2}
									<span
										class="text-primary-500 absolute right-2 bottom-0 text-xs font-black uppercase"
									>
										3 ft
									</span>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			{/if}
		</div>
	</section>

	<!-- DIRECTORY RESULTS -->
	<section
		class="bg-surface-950 text-surface-50 @container flex flex-col gap-8 px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
		aria-labelledby="group-listings-heading"
	>
		<!-- Directory toolbar -->
		<div class="flex flex-wrap items-end justify-between gap-4">
			<div class="flex min-w-0 flex-col gap-2">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">Directory</p>
				<h2
					id="group-listings-heading"
					class="text-surface-50! m-0 min-w-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] wrap-anywhere uppercase italic sm:text-6xl"
				>
					Group listings
				</h2>
			</div>
			{#if groups.length > 0}
				<p class="text-surface-300 m-0 text-sm font-bold tracking-wide uppercase tabular-nums">
					{filteredGroups.length} group{filteredGroups.length === 1 ? '' : 's'}
					· {totalEvents} upcoming event{totalEvents === 1 ? '' : 's'}
				</p>
			{/if}
			<LiveStatusRegion message={volunteerGroupsStatusMessage} announceKey={normalizedSearchTerm} />
		</div>

		<!-- Lane divider -->
		<div
			class="h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
			aria-hidden="true"
		></div>

		{#if filteredGroups.length}
			<ol class="border-surface-50 m-0 list-none border-t-2 p-0" transition:slide>
				{#each filteredGroups as group, i (group.id ?? group.slug ?? i)}
					{@const logoUrl = group.logo_url
						? optimizedImageUrl(group.logo_url, {
								width: 128,
								height: 128,
								quality: 68
							})
						: ''}
					{@const headingHref = groupHeadingHref(group)}
					{@const profileHref = groupProfileHref(group)}
					{@const showAllEvents = (group.total_event_count ?? group.events?.length ?? 0) > 3}
					{@const allEventsHref = showAllEvents ? groupAllEventsHref(group) : ''}
					<li class="border-surface-800 flex flex-col gap-6 border-b-2 py-10" transition:slide>
						<!-- Group header row -->
						<div
							class="flex flex-col gap-6 @[52rem]:flex-row @[52rem]:items-start @[52rem]:justify-between"
						>
							<div class="flex min-w-0 flex-wrap items-start gap-4 sm:flex-nowrap sm:gap-6">
								<span
									class="text-tertiary-500 w-10 shrink-0 text-3xl leading-none font-black italic tabular-nums sm:w-14 sm:text-5xl"
								>
									{String(i + 1).padStart(2, '0')}
								</span>

								<!-- Logo / initials tile -->
								<div class="shrink-0">
									{#if logoUrl && !failedImageUrls[logoUrl]}
										<span class="bg-surface-50 flex h-16 w-16 items-center justify-center p-1.5">
											<img
												src={logoUrl}
												alt="{group.name} logo"
												loading="lazy"
												width="64"
												height="64"
												decoding="async"
												class="h-full w-full object-contain"
												use:watchImageError={() => markImageFailed(logoUrl)}
											/>
										</span>
									{:else}
										<div
											class="bg-tertiary-500 text-surface-950 flex h-16 w-16 items-center justify-center text-lg font-black uppercase"
										>
											{groupInitials(group.name)}
										</div>
									{/if}
								</div>

								<!-- Group name + meta -->
								<div class="flex min-w-0 flex-1 basis-48 flex-col gap-1.5">
									<h3
										class="text-surface-50! m-0 min-w-0 text-2xl leading-tight font-black wrap-anywhere uppercase italic sm:text-3xl"
									>
										{#if headingHref}
											<a
												href={headingHref}
												class="text-surface-50 hover:text-primary-500 transition hover:no-underline"
											>
												{group.name}
											</a>
										{:else}
											{group.name}
										{/if}
									</h3>
									{#if locationLabel(group)}
										<div
											class="text-primary-500 flex items-center gap-1.5 text-xs font-bold tracking-wide uppercase"
										>
											<IconMapPin class="h-3.5 w-3.5 shrink-0" />
											<span class="wrap-anywhere">{locationLabel(group)}</span>
										</div>
									{/if}
									{#if group.tagline}
										<p class="text-surface-300 m-0 max-w-2xl text-sm leading-relaxed wrap-anywhere">
											{group.tagline}
										</p>
									{/if}
								</div>
							</div>

							<!-- Action buttons -->
							{#if allEventsHref || profileHref}
								<div class="flex shrink-0 flex-wrap items-center gap-3 sm:pl-14 @[52rem]:pl-0">
									{#if allEventsHref}
										<a
											href={allEventsHref}
											class="group bg-tertiary-500 text-surface-950 hover:bg-primary-500 inline-flex items-center justify-center gap-2 px-5 py-3 text-xs font-black tracking-wide whitespace-nowrap uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
										>
											All events
											<IconArrowRight class="h-4 w-4 transition group-hover:translate-x-1" />
										</a>
									{/if}
									{#if profileHref}
										<a
											href={profileHref}
											class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex items-center justify-center gap-2 border-2 px-5 py-2.5 text-xs font-black tracking-wide whitespace-nowrap uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
										>
											<IconBuilding2 class="h-4 w-4" />
											Group profile
										</a>
									{/if}
								</div>
							{/if}
						</div>

						<!-- Event sub-list (ruled rows, no nested cards) -->
						<ul class="border-surface-800 m-0 list-none border-t p-0 @[52rem]:ml-20">
							{#each group.events as event (event.id ?? event.slug)}
								<li
									class="border-surface-800 flex flex-col gap-4 border-b py-4 sm:flex-row sm:items-center sm:justify-between"
								>
									<div class="flex min-w-0 flex-col gap-1">
										<a
											href={`/volunteer/${event.slug}`}
											class="text-surface-50 hover:text-primary-500 block min-w-0 text-lg leading-tight font-black wrap-anywhere uppercase hover:no-underline"
										>
											{event.title}
										</a>
										<div
											class="text-surface-300 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-bold tracking-wide uppercase"
										>
											<span class="text-primary-500 flex items-center gap-1.5">
												<IconCalendar class="h-3.5 w-3.5" />
												<strong>{eventDateRange(event)}</strong>
											</span>
											{#if eventTimeRange(event)}
												{@const groupEventTzBadge = eventTimezoneBadge(event)}
												<span class="inline-flex flex-wrap items-center gap-1.5">
													<span>{eventTimeRange(event)}</span>
													{#if groupEventTzBadge}
														<span
															class="border-surface-600 bg-surface-900 text-primary-500 border px-1.5 py-0.5 text-[10px] leading-none font-black tracking-[0.14em] uppercase"
														>
															{groupEventTzBadge}
														</span>
													{/if}
												</span>
											{/if}
										</div>
									</div>
									<div class="flex shrink-0 flex-wrap items-center gap-2">
										{#if event.can_manage}
											<a
												href={`/volunteer/${event.slug}/edit`}
												class="border-secondary-500 text-surface-50 hover:bg-secondary-500 inline-flex items-center justify-center border-2 px-4 py-2 text-xs font-black tracking-wide whitespace-nowrap uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											>
												Edit
											</a>
											<a
												href={`/volunteer/${event.slug}/manage`}
												class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 inline-flex items-center justify-center px-4 py-2 text-xs font-black tracking-wide whitespace-nowrap uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											>
												Manage
											</a>
										{:else}
											<a
												href={`/volunteer/${event.slug}`}
												class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex items-center justify-center gap-1.5 px-5 py-2.5 text-xs font-black tracking-wide whitespace-nowrap uppercase transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											>
												<IconHeartHandshake class="h-3.5 w-3.5" />
												Volunteer
											</a>
										{/if}
									</div>
								</li>
							{/each}
						</ul>
					</li>
				{/each}
			</ol>
		{:else}
			<div class="border-surface-50 flex flex-col gap-5 border-t-2 py-12" transition:slide>
				<p
					class="text-tertiary-500 m-0 flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
				>
					<IconUsers class="h-4 w-4" />
					<span>Directory status</span>
				</p>
				<h3
					class="text-surface-50! m-0 min-w-0 text-3xl font-black wrap-anywhere uppercase italic sm:text-5xl"
				>
					{#if searchTerm}
						No groups match "{searchTerm}"
					{:else}
						No upcoming volunteer events yet
					{/if}
				</h3>
				<p class="text-surface-300 m-0 max-w-xl text-lg leading-relaxed">
					{#if searchTerm}
						Try a different search term or clear the filter to see all groups.
					{:else}
						All scheduled group volunteer shifts have wrapped up for now. Pitch in today through
						ongoing roles on Get Involved, or browse local riding groups.
					{/if}
				</p>
				{#if searchTerm}
					<div>
						<button
							type="button"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 min-w-11 items-center justify-center border-[3px] px-6 py-3 text-sm font-black tracking-wide uppercase motion-safe:transition"
							onclick={clearSearch}
						>
							Clear search
						</button>
					</div>
				{:else}
					<div class="flex flex-wrap items-center gap-4 pt-2">
						<a
							href="/get-involved"
							class="group bg-primary-500 text-surface-950 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 px-6 py-3.5 text-sm font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
						>
							<span>Explore open roles</span>
							<IconArrowRight
								class="h-4 w-4 shrink-0 motion-safe:transition motion-safe:group-hover:translate-x-1"
							/>
						</a>
						<a
							href="/groups"
							class="border-surface-50 text-surface-50 hover:bg-surface-50 hover:text-surface-950 inline-flex min-h-11 min-w-11 items-center justify-center gap-2 border-[3px] px-6 py-3 text-sm font-black tracking-wide uppercase hover:no-underline motion-safe:transition"
						>
							<IconBuilding2 class="h-4 w-4" />
							<span>Browse groups</span>
						</a>
					</div>
				{/if}
			</div>
		{/if}
	</section>
</FullBleedShell>
