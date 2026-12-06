<script>
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconFolderOpen from '@lucide/svelte/icons/folder-open';
	import IconImage from '@lucide/svelte/icons/image';
	import IconLayoutGrid from '@lucide/svelte/icons/layout-grid';
	import IconLink from '@lucide/svelte/icons/link';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconX from '@lucide/svelte/icons/x';
	import { page } from '$app/state';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import {
		buildGroupAssetSearchHref,
		cleanGroupAssetSearchQuery,
		filterGroupAssetsByQuery,
		parseGroupAssetSearchParams,
		resolveActiveThumbnailScrollLeft
	} from '#lib/groups/assets';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { tick } from 'svelte';
	import { fade } from 'svelte/transition';

	/** @type {Record<string, any>} */
	let { data } = $props();

	const baseAssetsPath = $derived(`/groups/${data.group?.slug || ''}/assets`);

	const urlFilter = $derived(
		parseGroupAssetSearchParams(page.url.searchParams, {
			defaultCategory: data.active_bucket || data.activeBucketSlug || 'all'
		})
	);

	const activeCategory = $derived.by(() => {
		const requested = urlFilter.hasExplicitCategory
			? urlFilter.category
			: data.active_bucket || data.activeBucketSlug || urlFilter.category;
		if (requested === 'all') return 'all';
		const exists = (data.buckets || []).some((bucket) => bucket.slug === requested);
		return exists ? requested : 'all';
	});

	const activeBucket = $derived(
		activeCategory === 'all'
			? null
			: (data.buckets || []).find((bucket) => bucket.slug === activeCategory) || null
	);

	const serverQuery = $derived(
		typeof data.q === 'string'
			? cleanGroupAssetSearchQuery(data.q)
			: cleanGroupAssetSearchQuery(page.url.searchParams.get('q'))
	);

	let searchQuery = $derived(serverQuery);

	/** @type {HTMLDialogElement | null} */
	let lightboxDialog = $state(null);
	/** @type {HTMLElement | null} */
	let lightboxThumbnailsEl = $state(null);
	let lightboxIndex = $state(0);
	/** @type {Record<string, any>[]} */
	let lightboxItems = $state([]);
	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	const groupLogoSrc = $derived(
		data.group?.logo_url
			? optimizedImageUrl(data.group.logo_url, { width: 160, height: 160, quality: 68 })
			: ''
	);
	const showGroupLogo = $derived(Boolean(groupLogoSrc && !failedImageUrls[groupLogoSrc]));

	function photoThumbSrc(href) {
		return optimizedImageUrl(href, { width: 640, height: 640, quality: 66 });
	}

	function lightboxStageSrc(href) {
		return optimizedImageUrl(href, { width: 1600, quality: 72 });
	}

	function lightboxThumbSrc(href) {
		return optimizedImageUrl(href, { width: 160, height: 160, quality: 64 });
	}

	/**
	 * @param {HTMLElement | null} container
	 * @param {number} index
	 * @param {number} total
	 */
	function syncThumbnailStripScroll(container, index, total) {
		const nextScrollLeft = resolveActiveThumbnailScrollLeft(container, index, total);
		if (nextScrollLeft === null || !container) return;
		container.scrollLeft = nextScrollLeft;
	}

	$effect(() => {
		if (!lightboxItems.length || typeof document === 'undefined') return;
		const root = document.documentElement;
		const body = document.body;
		const prevRootOverflow = root.style.overflow;
		const prevBodyOverflow = body.style.overflow;
		root.style.overflow = 'hidden';
		body.style.overflow = 'hidden';
		return () => {
			root.style.overflow = prevRootOverflow;
			body.style.overflow = prevBodyOverflow;
		};
	});

	$effect(() => {
		const index = lightboxIndex;
		const total = lightboxItems.length;
		const container = lightboxThumbnailsEl;
		if (!container || total <= 1) return;
		syncThumbnailStripScroll(container, index, total);
		let cancelled = false;
		void tick().then(() => {
			if (cancelled || lightboxThumbnailsEl !== container) return;
			syncThumbnailStripScroll(container, lightboxIndex, lightboxItems.length);
		});
		return () => {
			cancelled = true;
		};
	});

	function iconForBucket(bucketSlug) {
		if (bucketSlug === 'photos') return IconImage;
		if (bucketSlug === 'links') return IconLink;
		if (bucketSlug === 'all') return IconLayoutGrid;
		return IconFileText;
	}

	function getBucketRawAssets(bucket) {
		if (!bucket) return [];
		return bucket.assets || bucket.image_assets || bucket.link_assets || [];
	}

	function filteredAssets(bucket, query) {
		return filterGroupAssetsByQuery(getBucketRawAssets(bucket), query);
	}

	function categoryHref(categorySlug) {
		return buildGroupAssetSearchHref(baseAssetsPath, {
			category: categorySlug,
			q: searchQuery
		});
	}

	const clearSearchHref = $derived(
		buildGroupAssetSearchHref(baseAssetsPath, {
			category: activeCategory,
			q: ''
		})
	);

	const hasActiveQuery = $derived(Boolean(searchQuery.trim() || serverQuery));

	async function openLightbox(items, index) {
		if (!items?.length) return;
		lightboxItems = items;
		lightboxIndex = index;
		await tick();
		if (lightboxDialog && !lightboxDialog.open) {
			lightboxDialog.showModal();
		}
		syncThumbnailStripScroll(lightboxThumbnailsEl, lightboxIndex, lightboxItems.length);
	}

	function closeLightbox() {
		if (lightboxDialog?.open) {
			lightboxDialog.close();
		} else {
			handleLightboxClose();
		}
	}

	function handleLightboxClose() {
		lightboxItems = [];
		lightboxIndex = 0;
	}

	function previousImage() {
		if (!lightboxItems.length) return;
		lightboxIndex = lightboxIndex <= 0 ? lightboxItems.length - 1 : lightboxIndex - 1;
	}

	function nextImage() {
		if (!lightboxItems.length) return;
		lightboxIndex = lightboxIndex >= lightboxItems.length - 1 ? 0 : lightboxIndex + 1;
	}

	const filteredBuckets = $derived(
		(data.buckets || []).map((bucket) => ({
			...bucket,
			filteredAssets: filteredAssets(bucket, searchQuery)
		}))
	);

	const visibleAllBuckets = $derived(
		filteredBuckets.filter((bucket) => bucket.filteredAssets.length > 0)
	);

	const activeAssets = $derived(activeBucket ? filteredAssets(activeBucket, searchQuery) : []);

	const totalCount = $derived(
		(data.buckets || []).reduce((sum, bucket) => sum + (bucket.asset_count || 0), 0)
	);
</script>

<PageTitle
	title="Shared Assets"
	context={data.group?.name || ''}
	separator=" · "
	suffix=" | 3 Feet Please"
/>

<div class="mx-auto max-w-6xl space-y-6 px-3 py-4 md:px-4 lg:px-6 lg:py-6">
	<!-- Hero Section -->
	<section
		class="border-surface-800 bg-surface-950 border-t-primary-500 @container relative min-w-0 border-2 border-t-4"
		aria-labelledby="group-assets-heading"
		in:fade={{ duration: 250 }}
	>
		<div
			class="relative z-10 flex flex-col gap-6 p-5 sm:p-6 @[48rem]:flex-row @[48rem]:items-start @[48rem]:justify-between"
		>
			<div class="flex min-w-0 flex-wrap items-start gap-4 sm:flex-nowrap">
				{#if showGroupLogo}
					<img
						src={groupLogoSrc}
						alt="{data.group.name} logo"
						class="border-surface-500 bg-surface-900 h-16 w-16 shrink-0 border-2 object-cover lg:h-20 lg:w-20"
						use:watchImageError={() => markImageFailed(groupLogoSrc)}
					/>
				{:else}
					<div
						class="bg-surface-900 border-surface-500 text-primary-500 flex h-16 w-16 shrink-0 items-center justify-center border-2 lg:h-20 lg:w-20"
					>
						<IconUsers class="h-8 w-8" aria-hidden="true" />
					</div>
				{/if}

				<div class="min-w-0 flex-1 basis-40 space-y-1.5">
					<div class="flex flex-wrap items-center gap-2">
						<span
							class="bg-secondary-500 text-surface-50 px-2.5 py-1 text-[0.65rem] font-black tracking-[0.2em] uppercase"
						>
							Shared Assets
						</span>
						<span class="text-surface-300 text-xs font-bold tabular-nums">{totalCount} items</span>
					</div>
					<h1
						id="group-assets-heading"
						class="text-surface-50! m-0 min-w-0 text-2xl font-black tracking-tight wrap-anywhere uppercase italic lg:text-4xl"
					>
						{data.group?.name}
					</h1>
				</div>
			</div>

			<div
				class="flex shrink-0 flex-wrap items-center gap-2.5 @[48rem]:flex-col @[48rem]:items-end"
			>
				{#if data.can_edit}
					<a
						href="/groups/{data.group.slug}/manage/assets"
						class="btn border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 inline-flex items-center gap-2 border-2 px-4 py-2.5 text-xs font-black uppercase"
					>
						<IconFolderOpen class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Manage assets</span>
					</a>
				{/if}
				{#if data.group?.is_published !== false}
					<a
						href="/groups/{data.group.slug}"
						class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 inline-flex items-center gap-2 border-2 px-4 py-2.5 text-xs font-black uppercase"
					>
						<IconArrowLeft class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>Back to group</span>
					</a>
				{/if}
			</div>
		</div>

		<!-- Tab Navigation -->
		<div class="border-surface-800 bg-surface-900 border-t-2 px-4 sm:px-6">
			<nav
				class="manage-tabs flex items-stretch gap-0 overflow-x-auto"
				aria-label="Asset categories"
			>
				<a
					href={categoryHref('all')}
					data-sveltekit-preload-data="hover"
					class="tab-link flex shrink-0 items-center gap-2 border-b-4 px-3.5 py-3 text-xs font-black tracking-[0.14em] uppercase transition-colors sm:px-4
						{activeCategory === 'all'
						? 'border-primary-500 bg-surface-950 text-primary-500'
						: 'text-surface-300 hover:border-surface-600 hover:bg-surface-950 hover:text-surface-50 border-transparent'}"
					aria-current={activeCategory === 'all' ? 'page' : undefined}
				>
					<IconLayoutGrid class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>All</span>
					<span
						class="px-2 py-0.5 text-xs font-black tabular-nums
							{activeCategory === 'all' ? 'bg-primary-500 text-surface-950' : 'bg-surface-800 text-surface-200'}"
					>
						{totalCount}
					</span>
				</a>
				{#each data.buckets || [] as bucket (bucket.slug)}
					{@const Icon = iconForBucket(bucket.slug)}
					{@const isActive = activeCategory === bucket.slug}
					<a
						href={categoryHref(bucket.slug)}
						data-sveltekit-preload-data="hover"
						class="tab-link flex shrink-0 items-center gap-2 border-b-4 px-3.5 py-3 text-xs font-black tracking-[0.14em] uppercase transition-colors sm:px-4
							{isActive
							? 'border-primary-500 bg-surface-950 text-primary-500'
							: 'text-surface-300 hover:border-surface-600 hover:bg-surface-950 hover:text-surface-50 border-transparent'}"
						aria-current={isActive ? 'page' : undefined}
					>
						<Icon class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>{bucket.label}</span>
						<span
							class="px-2 py-0.5 text-xs font-black tabular-nums
								{isActive ? 'bg-primary-500 text-surface-950' : 'bg-surface-800 text-surface-200'}"
						>
							{bucket.asset_count}
						</span>
					</a>
				{/each}
			</nav>
		</div>
	</section>

	<!-- Search Bar -->
	<section
		class="border-surface-800 bg-surface-900 border-2 p-4 sm:p-5"
		aria-labelledby="group-asset-search-label"
	>
		<form method="GET" action={baseAssetsPath} class="flex flex-col gap-2">
			<label
				id="group-asset-search-label"
				for="group-asset-search"
				class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
			>
				Search {activeCategory === 'all'
					? 'all shared assets'
					: activeBucket?.label?.toLowerCase() || 'assets'}
			</label>
			<input type="hidden" name="bucket" value={activeCategory} />
			<div class="flex flex-col gap-2 sm:flex-row">
				<div class="relative min-w-0 flex-1">
					<IconSearch
						class="text-surface-400 pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2"
						aria-hidden="true"
					/>
					<input
						id="group-asset-search"
						name="q"
						type="search"
						class="search-input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 min-h-11 w-full border-2 py-2.5 pr-4 pl-10 focus:outline-none pointer-coarse:text-base"
						placeholder="Search {activeCategory === 'all'
							? 'photos, files, and links'
							: activeBucket?.label?.toLowerCase() || 'assets'}..."
						bind:value={searchQuery}
					/>
				</div>
				<div class="flex flex-wrap items-center gap-2">
					<button
						type="submit"
						class="btn preset-filled-primary-500 min-h-11 px-5 py-2.5 text-xs font-black uppercase"
					>
						Search
					</button>
					{#if hasActiveQuery}
						<a
							href={clearSearchHref}
							onclick={() => {
								searchQuery = '';
							}}
							class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 inline-flex min-h-11 items-center justify-center border-2 px-4 py-2.5 text-xs font-black uppercase"
						>
							Clear
						</a>
					{/if}
				</div>
			</div>
		</form>
	</section>

	<!-- Content Section -->
	{#if activeCategory === 'all'}
		{#if visibleAllBuckets.length > 0}
			<div class="flex flex-col gap-8">
				{#each visibleAllBuckets as bucket (bucket.slug)}
					{@const BucketIcon = iconForBucket(bucket.slug)}
					<section
						class="flex flex-col gap-4"
						aria-labelledby={`bucket-heading-${bucket.slug}`}
						in:fade={{ duration: 180 }}
					>
						<div class="border-surface-800 flex items-center justify-between gap-3 border-b-2 pb-3">
							<div class="flex min-w-0 items-center gap-3">
								<div
									class="bg-primary-500 text-surface-950 flex h-8 w-8 shrink-0 items-center justify-center"
								>
									<BucketIcon class="h-4 w-4" aria-hidden="true" />
								</div>
								<h2
									id={`bucket-heading-${bucket.slug}`}
									class="text-surface-50! m-0 text-xl font-black uppercase"
								>
									{bucket.label}
								</h2>
							</div>
							<span class="text-tertiary-500 text-xs font-black tabular-nums">
								{bucket.filteredAssets.length}
							</span>
						</div>

						{#if bucket.slug === 'photos'}
							<div class="photo-grid">
								{#each bucket.filteredAssets as asset, index (asset.id ?? asset.href ?? index)}
									{@const thumbSrc = photoThumbSrc(asset.href)}
									<button
										type="button"
										aria-label={`Preview ${asset.title}`}
										class="photo-card group"
										onclick={() => openLightbox(bucket.filteredAssets, index)}
									>
										{#if thumbSrc && !failedImageUrls[thumbSrc]}
											<img
												src={thumbSrc}
												alt={asset.title || ''}
												loading="lazy"
												use:watchImageError={() => markImageFailed(thumbSrc)}
											/>
										{:else}
											<div
												class="bg-surface-900 text-primary-500 flex h-full w-full items-center justify-center"
											>
												<IconImage class="h-8 w-8" aria-hidden="true" />
												<span class="sr-only">{asset.title || `Photo ${index + 1}`}</span>
											</div>
										{/if}
										<div class="photo-overlay" aria-hidden="true">
											<IconImage class="h-6 w-6 text-white" aria-hidden="true" />
										</div>
									</button>
								{/each}
							</div>
						{:else}
							<div class="flex flex-col gap-3">
								{#each bucket.filteredAssets as asset, index (asset.id ?? `${asset.title}-${index}`)}
									{#if asset.isUnavailable}
										<div
											aria-disabled="true"
											class="bg-surface-950 text-surface-50 border-surface-800 flex items-start gap-4 rounded-none border-2 p-4"
										>
											<div
												class="bg-surface-900 text-surface-400 border-surface-800 flex h-11 w-11 shrink-0 items-center justify-center rounded-none border"
											>
												<IconFileText class="h-5 w-5" aria-hidden="true" />
											</div>
											<div class="min-w-0 flex-1">
												<div class="flex flex-wrap items-center justify-between gap-2">
													<h3
														class="text-surface-50! m-0 min-w-0 text-base font-bold wrap-anywhere"
													>
														{asset.title}
													</h3>
													<span
														class="border-surface-700 bg-surface-900 text-surface-300 shrink-0 rounded-none border px-2.5 py-1 text-[0.68rem] font-black tracking-[0.16em] uppercase"
													>
														Unavailable
													</span>
												</div>
												{#if asset.description}
													<p class="text-surface-300 m-0 mt-1 line-clamp-2 text-sm wrap-anywhere">
														{asset.description}
													</p>
												{/if}
												<div
													class="text-surface-300 mt-2 flex flex-wrap gap-3 text-xs tracking-wide uppercase"
												>
													{#if asset.file_name}
														<span class="wrap-anywhere">{asset.file_name}</span>
													{/if}
													{#if asset.sizeLabel}
														<span>{asset.sizeLabel}</span>
													{/if}
													{#if asset.createdLabel}
														<span>{asset.createdLabel}</span>
													{/if}
												</div>
											</div>
										</div>
									{:else}
										<a
											href={asset.href}
											target="_blank"
											rel="noopener noreferrer"
											class="border-surface-800 bg-surface-900 text-surface-50 hover:border-primary-500 group flex items-start gap-4 border-2 p-4 transition-colors hover:no-underline"
										>
											<div
												class="bg-secondary-500 text-surface-50 flex h-11 w-11 shrink-0 items-center justify-center"
											>
												{#if bucket.slug === 'links'}
													<IconLink class="h-5 w-5" aria-hidden="true" />
												{:else}
													<IconFileText class="h-5 w-5" aria-hidden="true" />
												{/if}
											</div>
											<div class="min-w-0 flex-1">
												<h3 class="text-surface-50! m-0 min-w-0 text-base font-bold wrap-anywhere">
													{asset.title}
												</h3>
												{#if asset.description}
													<p class="text-surface-300 m-0 mt-1 line-clamp-2 text-sm wrap-anywhere">
														{asset.description}
													</p>
												{/if}
												<div
													class="text-surface-300 mt-2 flex flex-wrap gap-3 text-xs tracking-wide uppercase"
												>
													{#if asset.file_name}
														<span class="wrap-anywhere">{asset.file_name}</span>
													{/if}
													{#if asset.sizeLabel}
														<span>{asset.sizeLabel}</span>
													{/if}
													{#if asset.createdLabel}
														<span>{asset.createdLabel}</span>
													{/if}
												</div>
											</div>
											<IconExternalLink
												class="text-primary-500 mt-1 h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5"
												aria-hidden="true"
											/>
										</a>
									{/if}
								{/each}
							</div>
						{/if}
					</section>
				{/each}
			</div>
		{:else}
			<section
				aria-label="Empty search results"
				class="border-surface-800 bg-surface-900 flex flex-col items-center justify-center border-2 px-6 py-12 text-center"
			>
				<div
					class="bg-secondary-500 text-surface-50 mb-4 flex h-14 w-14 items-center justify-center"
				>
					<IconSearch class="h-7 w-7" aria-hidden="true" />
				</div>
				<h2 class="text-surface-50! m-0 text-lg font-black uppercase">No matching assets found</h2>
				<p class="text-surface-300 m-0 mt-1 text-sm">
					{searchQuery ? 'Try a different search term.' : 'Assets will appear here when added.'}
				</p>
			</section>
		{/if}
	{:else if activeBucket}
		<section
			class="content-section"
			aria-label={`${activeBucket.label} list`}
			in:fade={{ duration: 200 }}
		>
			{#if activeBucket.slug === 'photos'}
				{#if activeAssets.length > 0}
					<div class="photo-grid">
						{#each activeAssets as asset, index (asset.id ?? asset.href ?? index)}
							{@const thumbSrc = photoThumbSrc(asset.href)}
							<button
								type="button"
								aria-label={`Preview ${asset.title}`}
								class="photo-card group"
								onclick={() => openLightbox(activeAssets, index)}
								in:fade={{ duration: 180, delay: index * 30 }}
							>
								{#if thumbSrc && !failedImageUrls[thumbSrc]}
									<img
										src={thumbSrc}
										alt={asset.title || ''}
										loading="lazy"
										use:watchImageError={() => markImageFailed(thumbSrc)}
									/>
								{:else}
									<div
										class="bg-surface-900 text-primary-500 flex h-full w-full items-center justify-center"
									>
										<IconImage class="h-8 w-8" aria-hidden="true" />
										<span class="sr-only">{asset.title || `Photo ${index + 1}`}</span>
									</div>
								{/if}
								<div class="photo-overlay" aria-hidden="true">
									<IconImage class="h-6 w-6 text-white" aria-hidden="true" />
								</div>
							</button>
						{/each}
					</div>
				{:else}
					<div
						class="border-surface-800 bg-surface-900 flex flex-col items-center justify-center border-2 px-6 py-12 text-center"
					>
						<div
							class="bg-secondary-500 text-surface-50 mb-4 flex h-14 w-14 items-center justify-center"
						>
							<IconImage class="h-7 w-7" aria-hidden="true" />
						</div>
						<h2 class="text-surface-50! m-0 text-lg font-black uppercase">No photos found</h2>
						<p class="text-surface-300 m-0 mt-1 text-sm">
							{searchQuery ? 'Try a different search term.' : 'Photos will appear here when added.'}
						</p>
					</div>
				{/if}
			{:else if activeAssets.length > 0}
				<div class="flex flex-col gap-3">
					{#each activeAssets as asset, index (asset.id ?? `${asset.title}-${index}`)}
						{#if asset.isUnavailable}
							<div
								aria-disabled="true"
								class="bg-surface-950 text-surface-50 border-surface-800 flex items-start gap-4 rounded-none border-2 p-4"
								in:fade={{ duration: 180, delay: index * 30 }}
							>
								<div
									class="bg-surface-900 text-surface-400 border-surface-800 flex h-11 w-11 shrink-0 items-center justify-center rounded-none border"
								>
									<IconFileText class="h-5 w-5" aria-hidden="true" />
								</div>
								<div class="min-w-0 flex-1">
									<div class="flex flex-wrap items-center justify-between gap-2">
										<h2 class="text-surface-50! m-0 min-w-0 text-base font-bold wrap-anywhere">
											{asset.title}
										</h2>
										<span
											class="border-surface-700 bg-surface-900 text-surface-300 shrink-0 rounded-none border px-2.5 py-1 text-[0.68rem] font-black tracking-[0.16em] uppercase"
										>
											Unavailable
										</span>
									</div>
									{#if asset.description}
										<p class="text-surface-300 m-0 mt-1 line-clamp-2 text-sm wrap-anywhere">
											{asset.description}
										</p>
									{/if}
									<div
										class="text-surface-300 mt-2 flex flex-wrap gap-3 text-xs tracking-wide uppercase"
									>
										{#if asset.file_name}
											<span class="wrap-anywhere">{asset.file_name}</span>
										{/if}
										{#if asset.sizeLabel}
											<span>{asset.sizeLabel}</span>
										{/if}
										{#if asset.createdLabel}
											<span>{asset.createdLabel}</span>
										{/if}
									</div>
								</div>
							</div>
						{:else}
							<a
								href={asset.href}
								target="_blank"
								rel="noopener noreferrer"
								class="border-surface-800 bg-surface-900 text-surface-50 hover:border-primary-500 group flex items-start gap-4 border-2 p-4 transition-colors hover:no-underline"
								in:fade={{ duration: 180, delay: index * 30 }}
							>
								<div
									class="bg-secondary-500 text-surface-50 flex h-11 w-11 shrink-0 items-center justify-center"
								>
									{#if activeBucket.slug === 'links'}
										<IconLink class="h-5 w-5" aria-hidden="true" />
									{:else}
										<IconFileText class="h-5 w-5" aria-hidden="true" />
									{/if}
								</div>
								<div class="min-w-0 flex-1">
									<h2 class="text-surface-50! m-0 min-w-0 text-base font-bold wrap-anywhere">
										{asset.title}
									</h2>
									{#if asset.description}
										<p class="text-surface-300 m-0 mt-1 line-clamp-2 text-sm wrap-anywhere">
											{asset.description}
										</p>
									{/if}
									<div
										class="text-surface-300 mt-2 flex flex-wrap gap-3 text-xs tracking-wide uppercase"
									>
										{#if asset.file_name}
											<span class="wrap-anywhere">{asset.file_name}</span>
										{/if}
										{#if asset.sizeLabel}
											<span>{asset.sizeLabel}</span>
										{/if}
										{#if asset.createdLabel}
											<span>{asset.createdLabel}</span>
										{/if}
									</div>
								</div>
								<IconExternalLink
									class="text-primary-500 mt-1 h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5"
									aria-hidden="true"
								/>
							</a>
						{/if}
					{/each}
				</div>
			{:else}
				<div
					class="border-surface-800 bg-surface-900 flex flex-col items-center justify-center border-2 px-6 py-12 text-center"
				>
					<div
						class="bg-secondary-500 text-surface-50 mb-4 flex h-14 w-14 items-center justify-center"
					>
						{#if activeBucket.slug === 'links'}
							<IconLink class="h-7 w-7" aria-hidden="true" />
						{:else}
							<IconFileText class="h-7 w-7" aria-hidden="true" />
						{/if}
					</div>
					<h2 class="text-surface-50! m-0 text-lg font-black uppercase">
						No {activeBucket.label.toLowerCase()} found
					</h2>
					<p class="text-surface-300 m-0 mt-1 text-sm">
						{searchQuery
							? 'Try a different search term.'
							: `${activeBucket.label} will appear here when added.`}
					</p>
				</div>
			{/if}
		</section>
	{/if}
</div>

<!-- Native Lightbox Modal -->
<dialog
	bind:this={lightboxDialog}
	aria-label="Group photo preview"
	class="border-surface-700 border-t-primary-500 bg-surface-950 text-surface-50 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-1.5rem)] w-[min(98vw,88rem)] border-2 border-t-4 p-0 open:flex open:flex-col"
	onclose={handleLightboxClose}
	onclick={(event) => {
		if (event.target === event.currentTarget) closeLightbox();
	}}
	onkeydown={(event) => {
		if (event.key === 'ArrowLeft') previousImage();
		if (event.key === 'ArrowRight') nextImage();
	}}
>
	{#if lightboxItems.length}
		{@const activeStageItem = lightboxItems[lightboxIndex]}
		{@const activeStageSrc = lightboxStageSrc(activeStageItem?.href)}
		<div class="flex max-h-[calc(100dvh-2rem)] min-h-0 flex-1 flex-col gap-3 p-4">
			<div class="border-surface-800 flex items-center justify-between gap-4 border-b pb-3">
				<div class="text-primary-500 text-sm font-black tabular-nums" aria-live="polite">
					{lightboxIndex + 1} / {lightboxItems.length}
				</div>
				<button
					type="button"
					class="lightbox-close bg-tertiary-500 text-surface-950 hover:bg-primary-500 cursor-pointer"
					onclick={closeLightbox}
					aria-label="Close lightbox"
				>
					<IconX class="h-5 w-5" aria-hidden="true" />
				</button>
			</div>

			<div class="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden">
				{#if activeStageSrc && !failedImageUrls[activeStageSrc]}
					<img
						src={activeStageSrc}
						alt={activeStageItem?.title || ''}
						class="max-h-[68dvh] w-full object-contain"
						use:watchImageError={() => markImageFailed(activeStageSrc)}
					/>
				{:else}
					<div
						class="bg-surface-900 border-surface-700 text-primary-500 flex h-full max-h-[28rem] w-full max-w-xl flex-col items-center justify-center gap-3 border-2 p-6"
					>
						<IconImage class="h-12 w-12" aria-hidden="true" />
						{#if activeStageItem?.title}
							<span class="text-surface-300 text-center text-sm font-bold wrap-anywhere">
								{activeStageItem.title}
							</span>
						{/if}
					</div>
				{/if}
				{#if lightboxItems.length > 1}
					<button
						type="button"
						class="lightbox-nav lightbox-nav-left bg-primary-500 text-surface-950 hover:bg-tertiary-500 cursor-pointer"
						onclick={previousImage}
						aria-label="Previous image"
					>
						<IconChevronLeft class="h-5 w-5" aria-hidden="true" />
					</button>
					<button
						type="button"
						class="lightbox-nav lightbox-nav-right bg-primary-500 text-surface-950 hover:bg-tertiary-500 cursor-pointer"
						onclick={nextImage}
						aria-label="Next image"
					>
						<IconChevronRight class="h-5 w-5" aria-hidden="true" />
					</button>
				{/if}
			</div>

			{#if lightboxItems.length > 1}
				<div bind:this={lightboxThumbnailsEl} class="lightbox-thumbnails">
					{#each lightboxItems as asset, index (asset.id ?? asset.href ?? index)}
						{@const miniSrc = lightboxThumbSrc(asset.href)}
						<button
							type="button"
							class="thumbnail {index === lightboxIndex ? 'active' : ''}"
							onclick={() => (lightboxIndex = index)}
							aria-label={`View image ${index + 1}`}
							aria-current={index === lightboxIndex ? 'true' : undefined}
						>
							{#if miniSrc && !failedImageUrls[miniSrc]}
								<img
									src={miniSrc}
									alt={asset.title || ''}
									use:watchImageError={() => markImageFailed(miniSrc)}
								/>
							{:else}
								<span
									class="bg-surface-900 text-primary-500 flex h-full w-full items-center justify-center"
								>
									<IconImage class="h-5 w-5" aria-hidden="true" />
								</span>
							{/if}
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</dialog>

<style>
	.manage-tabs {
		scrollbar-width: none;
		-ms-overflow-style: none;
	}

	.manage-tabs::-webkit-scrollbar {
		display: none;
	}

	.tab-link {
		white-space: nowrap;
	}

	.search-input {
		min-height: 2.75rem;
		font-size: 0.9375rem;
		border-radius: 0;
	}

	@media (pointer: coarse) {
		.search-input {
			font-size: max(16px, 1rem);
		}
	}

	/* Photo Grid */
	.photo-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.75rem;
	}

	@media (min-width: 640px) {
		.photo-grid {
			grid-template-columns: repeat(3, minmax(0, 1fr));
			gap: 1rem;
		}
	}

	@media (min-width: 1024px) {
		.photo-grid {
			grid-template-columns: repeat(4, minmax(0, 1fr));
		}
	}

	.photo-card {
		aspect-ratio: 1;
		position: relative;
		overflow: hidden;
		border-radius: 0;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-700);
		cursor: pointer;
		transition: border-color 200ms ease;
	}

	.photo-card:hover {
		border-color: var(--color-primary-500);
	}

	.photo-card img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	@media (prefers-reduced-motion: no-preference) {
		.photo-card img {
			transition: transform 300ms ease;
		}
		.photo-card:hover img {
			transform: scale(1.05);
		}
	}

	.photo-overlay {
		position: absolute;
		inset: 0;
		background: rgba(10, 10, 14, 0.7);
		display: flex;
		align-items: center;
		justify-content: center;
		opacity: 0;
		transition: opacity 200ms ease;
	}

	.photo-card:hover .photo-overlay {
		opacity: 1;
	}

	.lightbox-close {
		width: 2.75rem;
		height: 2.75rem;
		min-width: 2.75rem;
		min-height: 2.75rem;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 0;
	}

	.lightbox-nav {
		position: absolute;
		top: 50%;
		transform: translateY(-50%);
		width: 3rem;
		height: 3rem;
		min-width: 2.75rem;
		min-height: 2.75rem;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 0;
	}

	.lightbox-nav-left {
		left: 0.5rem;
	}

	.lightbox-nav-right {
		right: 0.5rem;
	}

	.lightbox-thumbnails {
		position: relative;
		display: flex;
		gap: 0.5rem;
		overflow-x: auto;
		padding: 0.25rem;
		scrollbar-width: none;
		-ms-overflow-style: none;
	}

	.lightbox-thumbnails::-webkit-scrollbar {
		display: none;
	}

	.thumbnail {
		flex: 0 0 3.5rem;
		height: 3.5rem;
		border-radius: 0;
		overflow: hidden;
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-700);
		transition: all 150ms ease;
		cursor: pointer;
		opacity: 0.7;
	}

	.thumbnail:hover {
		opacity: 0.95;
	}

	.thumbnail.active {
		border-color: var(--color-primary-500);
		opacity: 1;
	}

	.thumbnail img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	@media (max-width: 640px) {
		.lightbox-nav {
			opacity: 1;
			width: 2.75rem;
			height: 2.75rem;
		}
	}
</style>
