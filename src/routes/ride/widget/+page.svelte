<script>
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import { tick } from 'svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import SearchableSelect from '#lib/components/ui/SearchableSelect.svelte';
	import IconAlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconCode from '@lucide/svelte/icons/code-xml';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconLayout from '@lucide/svelte/icons/layout-template';
	import IconLink from '@lucide/svelte/icons/link';
	import IconRefreshCcw from '@lucide/svelte/icons/refresh-ccw';
	import IconSlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import IconX from '@lucide/svelte/icons/x';
	import {
		DEFAULT_RIDE_WIDGET_HEIGHT,
		DEFAULT_RIDE_WIDGET_RADIUS_MILES,
		MAX_RIDE_WIDGET_HEIGHT,
		MIN_RIDE_WIDGET_HEIGHT,
		buildRideWidgetSearchParams,
		normalizeRideWidgetConfig,
		parseRideWidgetConfigFromSearchParams
	} from '#lib/rides/widgetConfig';

	const DISTANCE_PRESETS = [5, 10, 25, 50, 100, 250];
	const PREVIEW_DEBOUNCE_MS = 350;
	const GEOCODE_DEBOUNCE_MS = 350;

	const { data } = $props();

	/** @type {Map<string, { latitude: number, longitude: number, label: string } | null>} */
	const geocodeCache = new Map();

	/**
	 * @param {any} config
	 */
	function buildStatelessQueryString(config) {
		try {
			return buildRideWidgetSearchParams(config, { compact: true }).toString();
		} catch {
			return buildRideWidgetSearchParams(config).toString();
		}
	}

	function computeInitialBuilderState() {
		const config = normalizeRideWidgetConfig(
			parseRideWidgetConfigFromSearchParams(page.url.searchParams, { partial: true })
		);
		const hasCoordinates = config.latitude !== null && config.longitude !== null;
		const hasRadius = Boolean(config.near || config.radiusMiles || hasCoordinates);
		const geoQuery = hasRadius ? config.near : config.location;
		const distMode = hasRadius
			? String(config.radiusMiles || DEFAULT_RIDE_WIDGET_RADIUS_MILES)
			: config.location
				? 'text'
				: String(DEFAULT_RIDE_WIDGET_RADIUS_MILES);
		const matchedOrg =
			(data?.organizations ?? []).find((org) => org.slug === config.organizationSlug) ??
			(data?.preselectedOrganization?.slug === config.organizationSlug
				? data.preselectedOrganization
				: null);
		const orgLabel = matchedOrg?.name || config.organizationSlug || '';
		const queryStr = buildStatelessQueryString(config);
		const framePath = queryStr ? `/ride/widget/frame?${queryStr}` : '/ride/widget/frame';

		return {
			config,
			hasCoordinates,
			geoQuery,
			distMode,
			orgLabel,
			framePath
		};
	}

	const initial = computeInitialBuilderState();

	let organizationSlug = $state(initial.config.organizationSlug);
	let organizationQuery = $state(initial.orgLabel);
	let organizationScope = $state(/** @type {'all' | 'active'} */ ('all'));
	let geographyQuery = $state(initial.geoQuery);
	let distanceMode = $state(initial.distMode);
	/** @type {{ latitude: number, longitude: number, query: string } | null} */
	let preservedCoordinates = $state(
		initial.hasCoordinates && initial.config.latitude !== null && initial.config.longitude !== null
			? {
					latitude: initial.config.latitude,
					longitude: initial.config.longitude,
					query: initial.geoQuery.trim()
				}
			: null
	);
	/**
	 * @type {{
	 *   status: 'idle' | 'loading' | 'resolved' | 'unmatched' | 'error',
	 *   query: string,
	 *   latitude: number | null,
	 *   longitude: number | null,
	 *   label: string
	 * }}
	 */
	let resolvedGeo = $state({
		status:
			initial.hasCoordinates &&
			initial.config.latitude !== null &&
			initial.config.longitude !== null
				? 'resolved'
				: 'idle',
		query: initial.geoQuery.trim(),
		latitude: initial.config.latitude,
		longitude: initial.config.longitude,
		label: initial.geoQuery.trim()
	});

	let defaultTab = $state(initial.config.defaultTab);
	let theme = $state(initial.config.theme);
	let density = $state(initial.config.density);
	let showUserFilters = $state(initial.config.showUserFilters);
	let showAddButton = $state(initial.config.showAddButton);
	let prefixCity = $state(initial.config.prefixCity);
	let difficultyColors = $state(initial.config.difficultyColors);
	let iframeHeight = $state(initial.config.iframeHeight);
	let excludeRideSlugs = $state(initial.config.excludeRideSlugs);

	let debouncedPreviewPath = $state(initial.framePath);
	let immediatePreviewFlush = false;
	/** @type {{ focus?: (options?: FocusOptions) => void } | null} */
	let organizationSelect = $state(null);
	/** @type {HTMLButtonElement | null} */
	let allClubsButtonEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let locationInputEl = $state(null);

	const organizations = $derived(Array.isArray(data?.organizations) ? data.organizations : []);
	const activeOrganizations = $derived(
		Array.isArray(data?.activeOrganizations)
			? data.activeOrganizations
			: organizations.filter((org) => Number(org?.rideCount ?? 0) > 0)
	);
	const scopedOrganizations = $derived(
		organizationScope === 'active' ? activeOrganizations : organizations
	);
	const selectedOrganization = $derived(
		organizations.find((org) => org.slug === organizationSlug) ??
			(organizationSlug && data?.preselectedOrganization?.slug === organizationSlug
				? data.preselectedOrganization
				: organizationSlug
					? { slug: organizationSlug, name: organizationSlug, city: '', state: '', rideCount: 0 }
					: null)
	);

	const showOrganizationPicker = $derived(organizations.length > 0 || Boolean(organizationSlug));

	/**
	 * Rank club matches by exact name/slug -> prefix -> word boundary -> substring -> rideCount -> A–Z
	 * so searching across 1,055+ clubs immediately surfaces exact and prefix matches within maxItems.
	 * @param {{ slug: string, name: string, city?: string, state?: string, rideCount?: number }} org
	 * @param {string} needle
	 */
	function scoreOrganizationMatch(org, needle) {
		const name = (org.name || '').toLowerCase();
		const slug = (org.slug || '').toLowerCase();
		const city = (org.city || '').toLowerCase();
		const state = (org.state || '').toLowerCase();
		if (name === needle || slug === needle) return 0;
		if (name.startsWith(needle) || slug.startsWith(needle)) return 1;
		if (
			name.split(/[\s-]+/).some((part) => part.startsWith(needle)) ||
			slug.split('-').some((part) => part.startsWith(needle))
		) {
			return 2;
		}
		if (city.startsWith(needle) || state === needle) return 3;
		const haystack = [name, slug, city, state].filter(Boolean).join(' ');
		if (haystack.includes(needle)) return 4;
		return -1;
	}

	const filteredOrganizations = $derived.by(() => {
		const trimmed = organizationQuery.trim().toLowerCase();
		if (!trimmed || (selectedOrganization && trimmed === selectedOrganization.name.toLowerCase())) {
			return scopedOrganizations;
		}
		return scopedOrganizations
			.map((org) => ({ org, score: scoreOrganizationMatch(org, trimmed) }))
			.filter((entry) => entry.score >= 0)
			.sort((a, b) => {
				if (a.score !== b.score) return a.score - b.score;
				const countDiff = Number(b.org.rideCount ?? 0) - Number(a.org.rideCount ?? 0);
				if (countDiff !== 0) return countDiff;
				return a.org.name.localeCompare(b.org.name);
			})
			.map((entry) => entry.org);
	});

	const radiusOptions = $derived.by(() => {
		const values = new Set(DISTANCE_PRESETS);
		if (distanceMode !== 'text') {
			const parsed = Number(distanceMode);
			if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 500) {
				values.add(parsed);
			}
		}
		return Array.from(values).sort((a, b) => a - b);
	});

	const trimmedGeography = $derived(geographyQuery.trim());
	const isRadiusMode = $derived(distanceMode !== 'text');

	$effect(() => {
		if (!browser) return;
		const query = trimmedGeography;
		if (!isRadiusMode || !query) {
			resolvedGeo = {
				status: 'idle',
				query: '',
				latitude: null,
				longitude: null,
				label: ''
			};
			return;
		}

		if (preservedCoordinates && preservedCoordinates.query === query) {
			resolvedGeo = {
				status: 'resolved',
				query,
				latitude: preservedCoordinates.latitude,
				longitude: preservedCoordinates.longitude,
				label: query
			};
			return;
		}

		const cacheKey = query.toLowerCase();
		if (geocodeCache.has(cacheKey)) {
			const cached = geocodeCache.get(cacheKey);
			resolvedGeo = cached
				? {
						status: 'resolved',
						query,
						latitude: cached.latitude,
						longitude: cached.longitude,
						label: cached.label
					}
				: {
						status: 'unmatched',
						query,
						latitude: null,
						longitude: null,
						label: ''
					};
			return;
		}

		const controller = new AbortController();
		resolvedGeo = {
			status: 'loading',
			query,
			latitude: null,
			longitude: null,
			label: ''
		};

		const timer = setTimeout(async () => {
			try {
				const response = await fetch(`/api/geocode?q=${encodeURIComponent(query)}&limit=1`, {
					signal: controller.signal
				});
				if (!response.ok) {
					resolvedGeo = {
						status: 'error',
						query,
						latitude: null,
						longitude: null,
						label: ''
					};
					return;
				}
				const payload = await response.json().catch(() => ({ data: [] }));
				const first = Array.isArray(payload?.data) ? payload.data[0] : null;
				if (
					first &&
					typeof first.latitude === 'number' &&
					Number.isFinite(first.latitude) &&
					typeof first.longitude === 'number' &&
					Number.isFinite(first.longitude)
				) {
					const hit = {
						latitude: first.latitude,
						longitude: first.longitude,
						label:
							typeof first.label === 'string' && first.label.trim() ? first.label.trim() : query
					};
					geocodeCache.set(cacheKey, hit);
					resolvedGeo = {
						status: 'resolved',
						query,
						latitude: hit.latitude,
						longitude: hit.longitude,
						label: hit.label
					};
				} else {
					geocodeCache.set(cacheKey, null);
					resolvedGeo = {
						status: 'unmatched',
						query,
						latitude: null,
						longitude: null,
						label: ''
					};
				}
			} catch (err) {
				if (/** @type {any} */ (err)?.name === 'AbortError') return;
				resolvedGeo = {
					status: 'error',
					query,
					latitude: null,
					longitude: null,
					label: ''
				};
			}
		}, GEOCODE_DEBOUNCE_MS);

		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	});

	const activeCoordinates = $derived.by(() => {
		if (!isRadiusMode) return null;
		if (!trimmedGeography) {
			return preservedCoordinates && !preservedCoordinates.query
				? {
						latitude: preservedCoordinates.latitude,
						longitude: preservedCoordinates.longitude
					}
				: null;
		}
		if (preservedCoordinates && preservedCoordinates.query === trimmedGeography) {
			return {
				latitude: preservedCoordinates.latitude,
				longitude: preservedCoordinates.longitude
			};
		}
		if (
			resolvedGeo.status === 'resolved' &&
			resolvedGeo.query === trimmedGeography &&
			resolvedGeo.latitude !== null &&
			resolvedGeo.longitude !== null
		) {
			return {
				latitude: resolvedGeo.latitude,
				longitude: resolvedGeo.longitude
			};
		}
		return null;
	});

	const normalizedConfig = $derived(
		normalizeRideWidgetConfig({
			organizationSlug,
			location: !isRadiusMode ? trimmedGeography : '',
			near: isRadiusMode ? trimmedGeography : '',
			radiusMiles:
				isRadiusMode && (trimmedGeography || activeCoordinates)
					? Number(distanceMode) || DEFAULT_RIDE_WIDGET_RADIUS_MILES
					: null,
			latitude: activeCoordinates?.latitude ?? null,
			longitude: activeCoordinates?.longitude ?? null,
			defaultTab,
			theme,
			density,
			iframeHeight,
			showUserFilters,
			showAddButton,
			prefixCity,
			difficultyColors,
			excludeRideSlugs
		})
	);

	const queryString = $derived(buildStatelessQueryString(normalizedConfig));
	const previewPath = $derived.by(() =>
		queryString ? `/ride/widget/frame?${queryString}` : '/ride/widget/frame'
	);
	const shareUrl = $derived.by(() => `${data.origin}${previewPath}`);
	const builderShareUrl = $derived.by(() =>
		queryString ? `${data.origin}/ride/widget?${queryString}` : `${data.origin}/ride/widget`
	);
	const isPreviewUpdating = $derived(debouncedPreviewPath !== previewPath);
	const embedCode = $derived.by(
		() =>
			`<iframe\n  src="${shareUrl}"\n  title="3FP Ride Listings"\n  loading="lazy"\n  width="100%"\n  height="${normalizedConfig.iframeHeight}"\n  style="border:0; width:100%; max-width:100%;"\n></iframe>`
	);

	$effect(() => {
		const targetPath = previewPath;
		if (targetPath === debouncedPreviewPath) return;
		if (immediatePreviewFlush) {
			immediatePreviewFlush = false;
			debouncedPreviewPath = targetPath;
			return;
		}
		const timer = setTimeout(() => {
			debouncedPreviewPath = targetPath;
		}, PREVIEW_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	});

	/**
	 * @param {{ slug: string, name: string, city?: string, state?: string, rideCount?: number }} org
	 */
	function formatOrganizationMeta(org) {
		const count = Number(org?.rideCount ?? 0);
		const countLabel =
			count > 0 ? `${count} ${count === 1 ? 'ride' : 'rides'}` : '0 upcoming rides';
		const place = [org?.city, org?.state].filter(Boolean).join(', ');
		return place ? `${place} · ${countLabel}` : countLabel;
	}

	/**
	 * @param {string} value
	 */
	function handleOrganizationQueryChange(value) {
		organizationQuery = value;
		if (!value.trim()) {
			organizationSlug = '';
		}
	}

	/**
	 * @param {{ slug: string, name: string }} org
	 */
	function handleOrganizationSelect(org) {
		if (!org?.slug) return;
		organizationSlug = org.slug;
		organizationQuery = org.name;
	}

	async function clearOrganization() {
		organizationSlug = '';
		organizationQuery = '';
		await tick();
		if (organizationSelect) {
			organizationSelect.focus?.({ preventScroll: true });
		} else if (allClubsButtonEl?.isConnected) {
			allClubsButtonEl.focus({ preventScroll: true });
		} else if (locationInputEl?.isConnected) {
			locationInputEl.focus({ preventScroll: true });
		}
	}

	function resetAll() {
		const defaults = normalizeRideWidgetConfig({});
		immediatePreviewFlush = true;
		organizationSlug = defaults.organizationSlug;
		organizationQuery = '';
		organizationScope = 'all';
		geographyQuery = '';
		distanceMode = String(DEFAULT_RIDE_WIDGET_RADIUS_MILES);
		preservedCoordinates = null;
		resolvedGeo = {
			status: 'idle',
			query: '',
			latitude: null,
			longitude: null,
			label: ''
		};
		defaultTab = defaults.defaultTab;
		theme = defaults.theme;
		density = defaults.density;
		iframeHeight = DEFAULT_RIDE_WIDGET_HEIGHT;
		showUserFilters = defaults.showUserFilters;
		showAddButton = defaults.showAddButton;
		prefixCity = defaults.prefixCity;
		difficultyColors = defaults.difficultyColors;
		excludeRideSlugs = [];
	}
</script>

<svelte:head>
	<title>Ride Widget Builder · 3 Feet Please</title>
	<meta
		name="description"
		content="Create an embeddable 3FP ride directory widget with list, calendar, and map views."
	/>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div class="widget-builder mx-auto flex w-full max-w-7xl flex-col gap-8">
	<!-- ══════════════════════ HERO ══════════════════════ -->
	<section class="builder-hero relative overflow-hidden rounded-3xl">
		<!-- Animated orbs -->
		<div class="app-orb app-orb-1" aria-hidden="true"></div>
		<div class="app-orb app-orb-2" aria-hidden="true"></div>
		<div class="app-orb app-orb-3" aria-hidden="true"></div>

		<div class="relative z-10 flex flex-wrap items-center justify-between gap-6 p-7 lg:p-10">
			<!-- Left: identity -->
			<div class="flex flex-col gap-4">
				<div class="flex flex-wrap items-center gap-2">
					<span class="chip preset-filled-primary-500 gap-1.5 font-semibold tracking-wide">
						<IconBike class="h-3.5 w-3.5" />
						Embeddable Directory
					</span>
					<span class="chip preset-tonal-secondary text-xs">iFrame Widget</span>
					<span class="chip preset-tonal-tertiary text-xs">Stateless URL</span>
				</div>
				<div>
					<h1
						class="builder-headline text-4xl font-extrabold tracking-tight text-balance lg:text-5xl"
					>
						Ride Widget Builder
					</h1>
					<p class="text-surface-200 mt-2 max-w-xl text-base leading-relaxed">
						Configure filters and styles, then copy the stateless iFrame code to embed a live ride
						directory on any site.
					</p>
				</div>
			</div>

			<!-- Right: Reset CTA -->
			<div class="flex flex-wrap items-center gap-3">
				<button
					type="button"
					class="btn preset-tonal-surface border-surface-600 dark:border-surface-400 text-surface-950-50 hover:border-primary-500 min-h-11 gap-2 border-2"
					onclick={resetAll}
				>
					<IconRefreshCcw class="h-4 w-4" />
					Reset
				</button>
			</div>
		</div>
	</section>

	{#if data?.legacyWidRetired}
		<div
			class="border-warning-500/40 bg-warning-500/10 flex items-start gap-3 rounded-2xl border p-4 text-sm"
			role="status"
		>
			<IconAlertTriangle class="text-warning-950 dark:text-warning-400 mt-0.5 h-5 w-5 shrink-0" />
			<div>
				<p class="font-semibold">Saved <code>?wid=</code> widget links have been retired</p>
				<p class="text-surface-700-300 mt-0.5">
					Ride widgets are now completely stateless and encode filters directly in a compact
					<code>?c=</code> URL. Re-select your club or location below and copy the updated embed code.
				</p>
			</div>
		</div>
	{/if}

	<!-- ══════════════════════ CONFIG FORM ══════════════════════ -->
	<section class="card preset-tonal-surface space-y-6 p-6">
		<!-- ── Geography ── -->
		<div class="config-section">
			<div class="config-section-label text-surface-700-300">
				<IconSlidersHorizontal class="h-3.5 w-3.5" />
				Geography & Filtering
			</div>
			<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
				<div class="flex flex-col gap-1.5">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<span class="label">Organization</span>
						<div class="flex flex-wrap items-center gap-1.5">
							{#if organizations.length > 0}
								<button
									bind:this={allClubsButtonEl}
									type="button"
									class={`btn btn-sm min-h-11 border-2 px-2.5 text-xs ${organizationScope === 'all' ? 'preset-filled-primary-500 border-surface-950 dark:border-primary-500' : 'preset-tonal-surface border-surface-600 dark:border-surface-400'}`}
									aria-pressed={organizationScope === 'all'}
									onclick={() => (organizationScope = 'all')}
								>
									All clubs ({organizations.length})
								</button>
								<button
									type="button"
									class={`btn btn-sm min-h-11 border-2 px-2.5 text-xs ${organizationScope === 'active' ? 'preset-filled-primary-500 border-surface-950 dark:border-primary-500' : 'preset-tonal-surface border-surface-600 dark:border-surface-400'}`}
									aria-pressed={organizationScope === 'active'}
									onclick={() => (organizationScope = 'active')}
								>
									Active hosts ({activeOrganizations.length})
								</button>
							{/if}
							{#if organizationSlug}
								<button
									type="button"
									class="text-secondary-700 dark:text-primary-300 inline-flex min-h-11 items-center gap-1 px-2 text-xs font-semibold hover:underline"
									onclick={clearOrganization}
								>
									<IconX class="h-3.5 w-3.5" />
									Clear organization
								</button>
							{/if}
						</div>
					</div>
					{#if showOrganizationPicker}
						{#if organizationScope === 'active' && activeOrganizations.length === 0 && !organizationSlug}
							<div
								class="border-surface-300-700 bg-surface-50-950 text-surface-700-300 flex min-h-11 items-center rounded-xl border px-3 py-2 text-sm"
								role="status"
							>
								No clubs currently host upcoming rides — switch to All clubs ({organizations.length})
								to pre-configure a club widget.
							</div>
						{:else}
							<SearchableSelect
								bind:this={organizationSelect}
								items={filteredOrganizations}
								query={organizationQuery}
								ariaLabel="Organization"
								placeholder={organizationScope === 'active'
									? `Search ${activeOrganizations.length} active ${activeOrganizations.length === 1 ? 'host' : 'hosts'}`
									: organizations.length
										? `All organizations — search ${organizations.length} ${organizations.length === 1 ? 'club' : 'clubs'} A–Z`
										: 'Preselected organization'}
								emptyMessage={organizationScope === 'active'
									? 'No active host organizations match your search.'
									: organizations.length
										? 'No organizations match your search.'
										: 'No other organizations currently host upcoming rides.'}
								maxItems={80}
								itemLabel={(org) => org.name}
								itemMeta={formatOrganizationMeta}
								onQueryChange={handleOrganizationQueryChange}
								onSelect={handleOrganizationSelect}
							/>
						{/if}
						{#if organizations.length > 0 && activeOrganizations.length === 0}
							<p class="text-surface-700-300 text-xs" role="status">
								0 clubs currently attach upcoming rides — club embeds will populate automatically as
								rides are published.
							</p>
						{/if}
					{:else}
						<div
							class="border-surface-300-700 bg-surface-50-950 text-surface-700-300 flex min-h-11 items-center rounded-xl border px-3 py-2 text-sm"
							role="status"
						>
							No upcoming rides attach a host group — showing all rides.
						</div>
					{/if}
				</div>

				<div class="flex flex-col gap-1.5">
					<label class="flex flex-col gap-1.5" for="widget-location-input">
						<span class="label">Location</span>
						<input
							id="widget-location-input"
							bind:this={locationInputEl}
							class="input min-h-11"
							bind:value={geographyQuery}
							oninput={() => {
								if (preservedCoordinates) preservedCoordinates = null;
							}}
							placeholder={isRadiusMode
								? 'Postal code, city, or address (e.g. 85281 or Tempe, AZ)'
								: 'City, state, or postal code'}
						/>
					</label>
					{#if isRadiusMode && trimmedGeography}
						{#if resolvedGeo.status === 'loading'}
							<p class="text-surface-700-300 text-xs" role="status">
								Resolving map coordinates for “{trimmedGeography}”…
							</p>
						{:else if resolvedGeo.status === 'resolved' && resolvedGeo.label}
							<p class="text-surface-700-300 text-xs" role="status">
								Matched: {resolvedGeo.label}
							</p>
						{:else if resolvedGeo.status === 'unmatched' || resolvedGeo.status === 'error'}
							<p class="text-error-800 dark:text-error-300 text-xs font-medium" role="alert">
								Unable to resolve “{trimmedGeography}” to coordinates — the widget will fail closed
								(0 rides) until a valid city or postal code is entered.
							</p>
						{/if}
					{/if}
				</div>

				<label class="flex flex-col gap-1.5" for="widget-distance-select">
					<span class="label">Distance</span>
					<select id="widget-distance-select" class="select min-h-11" bind:value={distanceMode}>
						{#each radiusOptions as miles}
							<option value={String(miles)}>Within {miles} miles</option>
						{/each}
						<option value="text">Text match (city, state, or zip)</option>
					</select>
				</label>
			</div>
		</div>

		<div class="border-surface-500/15 border-t"></div>

		<!-- ── Appearance ── -->
		<div class="config-section">
			<div class="config-section-label text-surface-700-300">
				<IconLayout class="h-3.5 w-3.5" />
				Appearance
			</div>
			<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
				<label class="flex flex-col gap-1.5" for="widget-default-tab">
					<span class="label">Default tab</span>
					<select id="widget-default-tab" class="select min-h-11" bind:value={defaultTab}>
						<option value="list">List</option>
						<option value="calendar">Calendar</option>
						<option value="map">Map</option>
					</select>
				</label>

				<label class="flex flex-col gap-1.5" for="widget-theme">
					<span class="label">Theme</span>
					<select id="widget-theme" class="select min-h-11" bind:value={theme}>
						<option value="auto">Auto</option>
						<option value="light">Light</option>
						<option value="dark">Dark</option>
					</select>
				</label>

				<label class="flex flex-col gap-1.5" for="widget-density">
					<span class="label">Density</span>
					<select id="widget-density" class="select min-h-11" bind:value={density}>
						<option value="comfortable">Comfortable</option>
						<option value="compact">Compact</option>
					</select>
				</label>

				<label class="flex flex-col gap-1.5" for="widget-iframe-height">
					<span class="label">iFrame height (px)</span>
					<input
						id="widget-iframe-height"
						class="input min-h-11"
						bind:value={iframeHeight}
						type="number"
						min={MIN_RIDE_WIDGET_HEIGHT}
						max={MAX_RIDE_WIDGET_HEIGHT}
						step="20"
					/>
				</label>
			</div>
		</div>

		<div class="border-surface-500/15 border-t"></div>

		<!-- ── Features ── -->
		<div class="config-section">
			<div class="config-section-label text-surface-700-300">
				<IconCode class="h-3.5 w-3.5" />
				Feature Flags
			</div>
			<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${showUserFilters ? 'is-on' : ''}`}
						role="switch"
						aria-labelledby="widget-flag-user-filters"
						aria-checked={showUserFilters}
						onclick={() => (showUserFilters = !showUserFilters)}
					>
						<span aria-hidden="true"></span>
					</button>
					<span id="widget-flag-user-filters">Allow end-user filters</span>
				</label>

				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${showAddButton ? 'is-on' : ''}`}
						role="switch"
						aria-labelledby="widget-flag-add-button"
						aria-checked={showAddButton}
						onclick={() => (showAddButton = !showAddButton)}
					>
						<span aria-hidden="true"></span>
					</button>
					<span id="widget-flag-add-button">Show Add event button</span>
				</label>

				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${difficultyColors ? 'is-on' : ''}`}
						role="switch"
						aria-labelledby="widget-flag-difficulty-colors"
						aria-checked={difficultyColors}
						onclick={() => (difficultyColors = !difficultyColors)}
					>
						<span aria-hidden="true"></span>
					</button>
					<span id="widget-flag-difficulty-colors">Color code by difficulty + legend</span>
				</label>

				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${prefixCity ? 'is-on' : ''}`}
						role="switch"
						aria-labelledby="widget-flag-prefix-city"
						aria-checked={prefixCity}
						onclick={() => (prefixCity = !prefixCity)}
					>
						<span aria-hidden="true"></span>
					</button>
					<span id="widget-flag-prefix-city">Prefix ride titles with city name</span>
				</label>
			</div>
		</div>
	</section>

	<!-- ══════════════════ PREVIEW + SHARE ══════════════════ -->
	<section class="grid gap-5 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.6fr)]">
		<!-- Single Embed & Share Panel -->
		<div class="card preset-tonal-surface flex flex-col gap-4 p-5" data-testid="embed-share-panel">
			<div>
				<p class="share-block-label text-surface-700-300">Embed & Share</p>
				<h2 class="text-xl font-bold">Ready-to-paste stateless widget</h2>
				<p class="text-surface-700-300 mt-1 text-sm">
					All filters, resolved coordinates, theme settings, and frame height are encoded directly
					in the URL — no database saving required.
				</p>
			</div>

			<div class="space-y-1.5">
				<span class="text-surface-700-300 text-xs font-semibold">iFrame embed snippet</span>
				<pre class="code-display"><code>{embedCode}</code></pre>
			</div>

			<div class="space-y-1.5">
				<span class="text-surface-700-300 text-xs font-semibold">Direct widget URL</span>
				<div class="code-display">{shareUrl}</div>
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<CopyStatusButton
					class="btn btn-sm preset-filled-primary-500 border-surface-950 dark:border-primary-500 min-h-11 gap-1.5 border-2"
					value={embedCode}
					label="Copy embed code"
					copiedLabel="Copied!"
					successMessage="Widget embed code copied to clipboard."
					errorMessage="Unable to copy embed code."
				/>
				<CopyStatusButton
					class="btn btn-sm preset-tonal-secondary border-secondary-500 dark:border-secondary-200 min-h-11 gap-1.5 border-2"
					value={shareUrl}
					icon={IconLink}
					label="Copy link"
					copiedLabel="Copied!"
					successMessage="Widget share URL copied to clipboard."
					errorMessage="Unable to copy widget URL."
				/>
				<CopyStatusButton
					class="btn btn-sm preset-tonal-tertiary border-surface-950 dark:border-tertiary-500 min-h-11 gap-1.5 border-2"
					value={builderShareUrl}
					icon={IconLink}
					label="Copy builder link"
					copiedLabel="Copied!"
					successMessage="Builder configuration link copied to clipboard."
					errorMessage="Unable to copy builder link."
				/>
				<a
					class="btn btn-sm preset-outlined-surface-950-50 min-h-11 gap-1.5 border-2"
					href={previewPath}
					target="_blank"
					rel="noopener noreferrer"
				>
					Open preview
					<IconExternalLink class="h-4 w-4" />
				</a>
			</div>

			<div
				class="border-surface-300-700 bg-surface-50-950/60 space-y-1.5 rounded-xl border p-3.5 text-sm"
			>
				<p class="font-semibold">How to embed</p>
				<ol class="text-surface-700-300 list-decimal space-y-1 pl-5 text-xs leading-relaxed">
					<li>Copy the iFrame embed snippet above.</li>
					<li>Paste it into any HTML block or custom embed section on your site and publish.</li>
					<li>
						Visitors can browse List, Calendar, and Map views, or submit rides via
						<code>/ride/new</code>.
					</li>
				</ol>
			</div>
		</div>

		<!-- Live Preview -->
		<div class="card preset-tonal-surface overflow-hidden p-4">
			<div class="mb-3 flex items-center justify-between gap-2 px-1">
				<div>
					<p class="label text-surface-700-300">Live Preview</p>
					<h2 class="text-xl font-bold">Widget preview</h2>
				</div>
				<p class="text-surface-700-300 text-xs" aria-live="polite">
					{isPreviewUpdating ? 'Updating preview…' : 'Updates automatically after typing pauses'}
				</p>
			</div>
			<iframe
				title="Ride widget preview"
				src={debouncedPreviewPath}
				style={`--preview-height:${normalizedConfig.iframeHeight}px;`}
				class="widget-preview-frame border-surface-500/20 bg-surface-50-950 w-full rounded-2xl border"
			></iframe>
		</div>
	</section>
</div>

<style>
	.widget-preview-frame {
		height: var(--preview-height);
	}

	@media (max-width: 639px) {
		.widget-preview-frame {
			height: min(var(--preview-height), 70vh);
			min-height: 360px;
		}
	}

	/* ── Hero ── */
	.builder-hero {
		background: color-mix(in oklab, var(--color-primary-500) 12%, var(--color-surface-950) 88%);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 25%, transparent);
	}

	.builder-headline {
		background: linear-gradient(
			135deg,
			color-mix(in oklab, var(--color-primary-300) 90%, white),
			color-mix(in oklab, var(--color-secondary-300) 80%, white)
		);
		-webkit-background-clip: text;
		-webkit-text-fill-color: transparent;
		background-clip: text;
	}

	/* ── Config Sections ── */
	.config-section {
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
	}

	.config-section-label {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		font-size: 0.7rem;
		font-weight: 700;
		letter-spacing: 0.18em;
		text-transform: uppercase;
		padding-left: 0.1rem;
	}

	/* ── Feature flag cards ── */
	.feature-flag-card {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.75rem 1rem;
		border-radius: 0.875rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 18%, transparent);
		background: color-mix(in oklab, var(--color-surface-500) 6%, transparent);
		cursor: pointer;
		transition:
			border-color 180ms ease,
			background 180ms ease;
		font-size: 0.875rem;
	}
	.feature-flag-card:hover {
		border-color: color-mix(in oklab, var(--color-primary-500) 35%, transparent);
		background: color-mix(in oklab, var(--color-primary-500) 5%, transparent);
	}

	/* ── Toggle switch ── */
	.toggle-switch {
		display: inline-flex;
		flex-shrink: 0;
		align-items: center;
		width: 2.75rem;
		height: 1.5rem;
		padding: 0.125rem;
		border-radius: 999px;
		border: 2px solid
			var(--control-border-adaptive, light-dark(var(--color-surface-600), var(--color-surface-400)));
		background: light-dark(var(--color-surface-200), var(--color-surface-800));
		transition:
			background-color 200ms ease,
			border-color 200ms ease;
		cursor: pointer;
	}
	.toggle-switch:focus-visible {
		outline: 2px solid
			var(--control-border-focus, light-dark(var(--color-surface-950), var(--color-primary-500)));
		outline-offset: 2px;
	}
	.toggle-switch span {
		width: 1rem;
		height: 1rem;
		border-radius: 999px;
		background: light-dark(var(--color-surface-950), var(--color-surface-50));
		transition: transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
	}
	.toggle-switch.is-on {
		background: var(--color-primary-500);
		border-color: light-dark(var(--color-surface-950), var(--color-primary-500));
	}
	.toggle-switch.is-on span {
		background: var(--color-surface-950);
		transform: translateX(1.2rem);
	}

	@media (pointer: coarse) {
		.toggle-switch {
			min-width: 3.5rem;
			width: 3.5rem;
			min-height: 2.75rem;
			height: 2.75rem;
			padding: 0.25rem;
		}
		.toggle-switch span {
			width: 1.25rem;
			height: 1.25rem;
		}
		.toggle-switch.is-on span {
			transform: translateX(1.5rem);
		}
	}

	.share-block-label {
		font-size: 0.68rem;
		font-weight: 700;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		margin-bottom: 0.25rem;
	}

	.code-display {
		background: color-mix(in oklab, var(--color-surface-950) 30%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 25%, transparent);
		border-radius: 0.6rem;
		padding: 0.65rem 0.8rem;
		font-size: 0.73rem;
		font-family: 'JetBrains Mono', 'Fira Mono', ui-monospace, monospace;
		overflow-x: auto;
		white-space: pre-wrap;
		word-break: break-all;
		line-height: 1.6;
		color: inherit;
	}
</style>
