<script>
	import { page } from '$app/state';
	import SearchableSelect from '#lib/components/ui/SearchableSelect.svelte';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCode from '@lucide/svelte/icons/code-xml';
	import IconCopy from '@lucide/svelte/icons/copy';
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

	const { data } = $props();

	function computeInitialBuilderState() {
		const config = normalizeRideWidgetConfig({
			...(data?.savedConfig ?? {}),
			...parseRideWidgetConfigFromSearchParams(page.url.searchParams, { partial: true })
		});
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
		const queryStr = buildRideWidgetSearchParams(config).toString();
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
	let geographyQuery = $state(initial.geoQuery);
	let distanceMode = $state(initial.distMode);
	/** @type {{ latitude: number, longitude: number } | null} */
	let preservedCoordinates = $state(
		initial.hasCoordinates && initial.config.latitude !== null && initial.config.longitude !== null
			? { latitude: initial.config.latitude, longitude: initial.config.longitude }
			: null
	);
	let defaultTab = $state(initial.config.defaultTab);
	let theme = $state(initial.config.theme);
	let density = $state(initial.config.density);
	let showUserFilters = $state(initial.config.showUserFilters);
	let showAddButton = $state(initial.config.showAddButton);
	let prefixCity = $state(initial.config.prefixCity);
	let difficultyColors = $state(initial.config.difficultyColors);
	let iframeHeight = $state(initial.config.iframeHeight);
	let excludeRideSlugs = $state(initial.config.excludeRideSlugs);

	let copyUrlState = $state(false);
	let copyCodeState = $state(false);
	let debouncedPreviewPath = $state(initial.framePath);
	let immediatePreviewFlush = false;

	const organizations = $derived(Array.isArray(data?.organizations) ? data.organizations : []);
	const selectedOrganization = $derived(
		organizations.find((org) => org.slug === organizationSlug) ??
			(organizationSlug && data?.preselectedOrganization?.slug === organizationSlug
				? data.preselectedOrganization
				: organizationSlug
					? { slug: organizationSlug, name: organizationSlug, city: '', state: '', rideCount: 0 }
					: null)
	);

	const showOrganizationPicker = $derived(organizations.length > 0 || Boolean(organizationSlug));

	const filteredOrganizations = $derived.by(() => {
		const trimmed = organizationQuery.trim().toLowerCase();
		if (!trimmed || (selectedOrganization && trimmed === selectedOrganization.name.toLowerCase())) {
			return organizations;
		}
		return organizations.filter((org) => {
			const haystack = [org.name, org.slug, org.city, org.state]
				.filter(Boolean)
				.join(' ')
				.toLowerCase();
			return haystack.includes(trimmed);
		});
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
	const activeCoordinates = $derived(
		isRadiusMode && !trimmedGeography && preservedCoordinates ? preservedCoordinates : null
	);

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

	const queryString = $derived(buildRideWidgetSearchParams(normalizedConfig).toString());
	const previewPath = $derived.by(() =>
		queryString ? `/ride/widget/frame?${queryString}` : '/ride/widget/frame'
	);
	const shareUrl = $derived.by(() => `${data.origin}${previewPath}`);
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
		const countLabel = `${count} ${count === 1 ? 'ride' : 'rides'}`;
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

	function clearOrganization() {
		organizationSlug = '';
		organizationQuery = '';
	}

	/**
	 * @param {string} value
	 * @param {'url' | 'code'} key
	 */
	async function copyText(value, key) {
		try {
			await navigator.clipboard.writeText(value);
			if (key === 'url') {
				copyUrlState = true;
				setTimeout(() => (copyUrlState = false), 1400);
			}
			if (key === 'code') {
				copyCodeState = true;
				setTimeout(() => (copyCodeState = false), 1400);
			}
		} catch (error) {
			console.error('Clipboard copy failed', error);
		}
	}

	function resetAll() {
		const defaults = normalizeRideWidgetConfig({});
		immediatePreviewFlush = true;
		organizationSlug = defaults.organizationSlug;
		organizationQuery = '';
		geographyQuery = '';
		distanceMode = String(DEFAULT_RIDE_WIDGET_RADIUS_MILES);
		preservedCoordinates = null;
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
					<span class="chip preset-tonal-tertiary text-xs">Live Preview</span>
				</div>
				<div>
					<h1
						class="builder-headline text-4xl font-extrabold tracking-tight text-balance lg:text-5xl"
					>
						Ride Widget Builder
					</h1>
					<p class="text-surface-200 mt-2 max-w-xl text-base leading-relaxed">
						Configure filters and styles, then copy the iFrame code to embed a live ride directory
						on any site.
					</p>
				</div>
			</div>

			<!-- Right: Reset CTA -->
			<div class="flex flex-wrap items-center gap-3">
				<button type="button" class="btn preset-tonal-surface gap-2" onclick={resetAll}>
					<IconRefreshCcw class="h-4 w-4" />
					Reset
				</button>
			</div>
		</div>
	</section>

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
					<div class="flex items-center justify-between gap-2">
						<span class="label">Organization</span>
						{#if organizationSlug}
							<button
								type="button"
								class="text-primary-700-300 inline-flex items-center gap-1 text-xs font-semibold hover:underline"
								onclick={clearOrganization}
							>
								<IconX class="h-3 w-3" />
								All organizations
							</button>
						{/if}
					</div>
					{#if showOrganizationPicker}
						<SearchableSelect
							items={filteredOrganizations}
							query={organizationQuery}
							ariaLabel="Organization"
							placeholder={organizations.length
								? `All organizations — search ${organizations.length} active ${organizations.length === 1 ? 'group' : 'groups'}`
								: 'Preselected organization'}
							emptyMessage={organizations.length
								? 'No active host organizations match your search.'
								: 'No other organizations currently host upcoming rides.'}
							maxItems={50}
							itemLabel={(org) => org.name}
							itemMeta={formatOrganizationMeta}
							onQueryChange={handleOrganizationQueryChange}
							onSelect={handleOrganizationSelect}
						/>
					{:else}
						<div
							class="border-surface-300-700 bg-surface-50-950 text-surface-700-300 flex min-h-11 items-center rounded-xl border px-3 py-2 text-sm"
							role="status"
						>
							No upcoming rides attach a host group — showing all rides.
						</div>
					{/if}
				</div>

				<label class="flex flex-col gap-1.5" for="widget-location-input">
					<span class="label">Location</span>
					<input
						id="widget-location-input"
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
						aria-label="Toggle end-user filters"
						aria-checked={showUserFilters}
						onclick={() => (showUserFilters = !showUserFilters)}
					>
						<span></span>
					</button>
					<span>Allow end-user filters</span>
				</label>

				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${showAddButton ? 'is-on' : ''}`}
						role="switch"
						aria-label="Toggle add event button"
						aria-checked={showAddButton}
						onclick={() => (showAddButton = !showAddButton)}
					>
						<span></span>
					</button>
					<span>Show Add event button</span>
				</label>

				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${difficultyColors ? 'is-on' : ''}`}
						role="switch"
						aria-label="Toggle difficulty color coding"
						aria-checked={difficultyColors}
						onclick={() => (difficultyColors = !difficultyColors)}
					>
						<span></span>
					</button>
					<span>Color code by difficulty + legend</span>
				</label>

				<label class="feature-flag-card">
					<button
						type="button"
						class={`toggle-switch ${prefixCity ? 'is-on' : ''}`}
						role="switch"
						aria-label="Toggle city prefix"
						aria-checked={prefixCity}
						onclick={() => (prefixCity = !prefixCity)}
					>
						<span></span>
					</button>
					<span>Prefix ride titles with city name</span>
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
				<h2 class="text-xl font-bold">Ready-to-paste widget</h2>
				<p class="text-surface-700-300 mt-1 text-sm">
					All filters, theme settings, and frame height are encoded directly in the URL — no saving
					required.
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
				<button
					type="button"
					class="btn btn-sm preset-filled-primary-500 gap-1.5"
					onclick={() => copyText(embedCode, 'code')}
				>
					{#if copyCodeState}
						<IconCheck class="h-4 w-4" />
						Copied!
					{:else}
						<IconCopy class="h-4 w-4" />
						Copy embed code
					{/if}
				</button>
				<button
					type="button"
					class="btn btn-sm preset-tonal-secondary gap-1.5"
					onclick={() => copyText(shareUrl, 'url')}
				>
					{#if copyUrlState}
						<IconCheck class="h-4 w-4" />
						Copied!
					{:else}
						<IconLink class="h-4 w-4" />
						Copy link
					{/if}
				</button>
				<a
					class="btn btn-sm preset-outlined-surface-950-50 gap-1.5"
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
		padding: 0.16rem;
		border-radius: 999px;
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 30%, transparent);
		background: color-mix(in oklab, var(--color-surface-500) 20%, transparent);
		transition:
			background-color 200ms ease,
			border-color 200ms ease;
		cursor: pointer;
	}
	.toggle-switch span {
		width: 1.1rem;
		height: 1.1rem;
		border-radius: 999px;
		background: var(--color-surface-50);
		transition: transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
		box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
	}
	.toggle-switch.is-on {
		background: color-mix(in oklab, var(--color-primary-500) 60%, transparent);
		border-color: color-mix(in oklab, var(--color-primary-500) 75%, transparent);
	}
	.toggle-switch.is-on span {
		transform: translateX(1.2rem);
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
