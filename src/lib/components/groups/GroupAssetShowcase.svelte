<script>
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconImage from '@lucide/svelte/icons/image';
	import IconLayoutGrid from '@lucide/svelte/icons/layout-grid';
	import IconLink from '@lucide/svelte/icons/link';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		buildGroupAssetSearchHref,
		cleanGroupAssetSearchQuery,
		filterGroupAssetsByQuery,
		resolveActiveThumbnailScrollLeft
	} from '#lib/groups/assets';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { tick } from 'svelte';
	import { fade } from 'svelte/transition';

	/** @type {{ slug?: string, groupSlug?: string, buckets?: Record<string, any>[] }} */
	let { slug = '', groupSlug = '', buckets = [] } = $props();

	/** @type {Record<string, boolean>} */
	let failedImageUrls = $state({});

	function markImageFailed(url) {
		if (!url || failedImageUrls[url]) return;
		failedImageUrls = { ...failedImageUrls, [url]: true };
	}

	function photoTileUrl(href) {
		return optimizedImageUrl(href, { width: 480, height: 480, quality: 66 });
	}

	function photoStageUrl(href) {
		return optimizedImageUrl(href, { width: 1600, quality: 72 });
	}

	function photoThumbUrl(href) {
		return optimizedImageUrl(href, { width: 160, height: 160, quality: 64 });
	}

	const DEFAULT_PREVIEW_COUNT = 3;
	const PHOTO_PREVIEW_COUNT = 12;

	let quickSearch = $state(cleanGroupAssetSearchQuery(page.url.searchParams.get('q')));
	let photoLightboxOpen = $state(false);
	/** @type {Record<string, any>[]} */
	let photoLightboxAssets = $state([]);
	let photoLightboxIndex = $state(0);
	/** @type {'single' | 'grid'} */
	let photoLightboxMode = $state('single');

	/** @type {HTMLDialogElement | null} */
	let lightboxDialogEl = $state(null);
	/** @type {HTMLElement | null} */
	let lightboxThumbnailsEl = $state(null);
	/** @type {HTMLElement | null} */
	let lightboxTriggerEl = null;

	const resolvedGroupSlug = $derived(slug || groupSlug || '');
	const assetsPageBasePath = $derived(`/groups/${resolvedGroupSlug}/assets`);
	const hasOpenModal = $derived(photoLightboxOpen && photoLightboxAssets.length > 0);

	$effect(() => {
		if (!lightboxDialogEl) return;
		if (hasOpenModal) {
			if (!lightboxDialogEl.open) {
				lightboxDialogEl.showModal();
			}
		} else if (lightboxDialogEl.open) {
			lightboxDialogEl.close();
		}
	});

	$effect(() => {
		if (!hasOpenModal || typeof document === 'undefined') return;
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
		const isOpen = photoLightboxOpen;
		const index = photoLightboxIndex;
		const total = photoLightboxAssets.length;
		const mode = photoLightboxMode;
		const container = lightboxThumbnailsEl;
		if (!isOpen || total <= 1 || !container) return;
		void mode;
		syncThumbnailStripScroll(container, index, total);
		let cancelled = false;
		void tick().then(() => {
			if (cancelled || !photoLightboxOpen || lightboxThumbnailsEl !== container) return;
			syncThumbnailStripScroll(container, photoLightboxIndex, photoLightboxAssets.length);
		});
		return () => {
			cancelled = true;
		};
	});

	function iconForBucket(bucketSlug) {
		if (bucketSlug === 'photos') return IconImage;
		if (bucketSlug === 'links') return IconLink;
		return IconFileText;
	}

	function listBucketAssets(bucket) {
		if (bucket.slug === 'photos') return bucket.image_assets ?? bucket.assets ?? [];
		if (bucket.slug === 'links') return bucket.link_assets ?? bucket.assets ?? [];
		return bucket.assets ?? [];
	}

	function bucketHref(bucketSlug) {
		return buildGroupAssetSearchHref(assetsPageBasePath, {
			category: bucketSlug,
			q: quickSearch
		});
	}

	function filteredAssets(bucket, query) {
		return filterGroupAssetsByQuery(listBucketAssets(bucket), query);
	}

	function previewAssets(bucket) {
		const count = bucket.slug === 'photos' ? PHOTO_PREVIEW_COUNT : DEFAULT_PREVIEW_COUNT;
		return filteredAssets(bucket, quickSearch).slice(0, count);
	}

	async function handleSearchSubmit(event) {
		event.preventDefault();
		await goto(
			buildGroupAssetSearchHref(assetsPageBasePath, {
				category: 'all',
				q: quickSearch
			})
		);
	}

	/**
	 * @param {Record<string, any>} bucket
	 * @param {{ index?: number, mode?: 'single' | 'grid', trigger?: EventTarget | null }} [options]
	 */
	async function openPhotoLightbox(bucket, { index = 0, mode = 'single', trigger = null } = {}) {
		const images = filteredAssets(bucket, quickSearch);
		if (!images.length) return;
		lightboxTriggerEl =
			trigger instanceof HTMLElement
				? trigger
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		photoLightboxAssets = images;
		photoLightboxIndex = Math.max(0, Math.min(index, images.length - 1));
		photoLightboxMode = mode;
		photoLightboxOpen = true;
		await tick();
		if (lightboxDialogEl && !lightboxDialogEl.open) {
			lightboxDialogEl.showModal();
		}
		syncThumbnailStripScroll(lightboxThumbnailsEl, photoLightboxIndex, photoLightboxAssets.length);
	}

	function closePhotoLightbox() {
		const savedTrigger = lightboxTriggerEl;
		lightboxTriggerEl = null;
		photoLightboxOpen = false;
		photoLightboxAssets = [];
		photoLightboxIndex = 0;
		photoLightboxMode = 'single';
		if (lightboxDialogEl?.open) {
			lightboxDialogEl.close();
		}
		void tick().then(() => {
			if (savedTrigger && savedTrigger.isConnected) {
				savedTrigger.focus({ preventScroll: true });
			}
		});
	}

	function previousPhoto() {
		if (!photoLightboxAssets.length) return;
		photoLightboxIndex =
			photoLightboxIndex <= 0 ? photoLightboxAssets.length - 1 : photoLightboxIndex - 1;
	}

	function nextPhoto() {
		if (!photoLightboxAssets.length) return;
		photoLightboxIndex =
			photoLightboxIndex >= photoLightboxAssets.length - 1 ? 0 : photoLightboxIndex + 1;
	}

	function shouldShowBucket(bucket) {
		return !quickSearch.trim() || previewAssets(bucket).length > 0;
	}

	const hasVisibleBuckets = $derived(buckets.some((bucket) => shouldShowBucket(bucket)));
</script>

{#if buckets.length}
	<div class="flex flex-col gap-6">
		<!-- Direct GET Search Form -->
		<form
			method="GET"
			action={assetsPageBasePath}
			class="flex flex-col gap-2"
			onsubmit={handleSearchSubmit}
		>
			<label
				for="resource-search"
				class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
			>
				Search resources
			</label>
			<input type="hidden" name="bucket" value="all" />
			<div class="border-surface-50 flex flex-wrap border-[3px] sm:flex-nowrap">
				<div class="relative min-w-0 flex-1 basis-40">
					<IconSearch
						class="text-surface-400 pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2"
						aria-hidden="true"
					/>
					<input
						id="resource-search"
						name="q"
						type="search"
						class="bg-surface-950 text-surface-50 placeholder:text-surface-400 min-h-11 w-full border-0 py-3 pr-4 pl-11 text-sm font-medium focus:outline-none pointer-coarse:text-base"
						placeholder="Search photos, links, and files..."
						bind:value={quickSearch}
					/>
				</div>
				<button
					type="submit"
					class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-2 px-5 py-3 text-xs font-black tracking-[0.16em] uppercase transition"
				>
					<span>Search</span>
					<IconArrowRight class="h-4 w-4" aria-hidden="true" />
				</button>
			</div>
		</form>

		<!-- Asset Buckets -->
		{#if hasVisibleBuckets}
			<div class="flex flex-col gap-6">
				{#each buckets as bucket (bucket.slug)}
					{#if shouldShowBucket(bucket)}
						{@const Icon = iconForBucket(bucket.slug)}
						{@const items = previewAssets(bucket)}
						<div class="border-surface-800 border-t-2 pt-5" in:fade={{ duration: 170 }}>
							<!-- Bucket Header -->
							<div class="mb-4 flex items-center justify-between gap-3">
								<div class="flex items-center gap-3">
									<span
										class="bg-primary-500 text-surface-950 flex h-8 w-8 shrink-0 items-center justify-center"
									>
										<Icon class="h-4 w-4" aria-hidden="true" />
									</span>
									<span class="text-surface-50 text-base font-black uppercase">{bucket.label}</span>
								</div>
								<a
									href={bucketHref(bucket.slug)}
									class="text-primary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center gap-1.5 px-2 text-xs font-black tracking-[0.16em] uppercase hover:no-underline"
								>
									<span>View all<span class="sr-only"> {bucket.label.toLowerCase()}</span></span>
									<IconArrowRight class="h-3.5 w-3.5" aria-hidden="true" />
								</a>
							</div>

							<!-- Bucket Content -->
							<div>
								{#if items.length}
									{#if bucket.slug === 'photos'}
										<div class="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
											{#each items as asset, index (asset.id ?? `${asset.href ?? 'photo'}-${index}`)}
												{@const tileSrc = photoTileUrl(asset.href)}
												<button
													type="button"
													aria-label={`Preview ${asset.title}`}
													class="group bg-surface-900 border-surface-800 hover:border-primary-500 relative aspect-square min-h-11 min-w-11 cursor-pointer overflow-hidden border-2 transition"
													onclick={(event) =>
														openPhotoLightbox(bucket, {
															index,
															mode: 'single',
															trigger: event.currentTarget
														})}
													in:fade={{ duration: 160 }}
												>
													{#if tileSrc && !failedImageUrls[tileSrc]}
														<img
															src={tileSrc}
															alt={asset.title}
															class="h-full w-full object-cover"
															loading="lazy"
															decoding="async"
															use:watchImageError={() => markImageFailed(tileSrc)}
														/>
														<div
															class="bg-surface-950/75 text-primary-500 absolute inset-0 flex items-center justify-center opacity-0 transition group-hover:opacity-100"
															aria-hidden="true"
														>
															<IconImage class="h-5 w-5" />
														</div>
													{:else}
														<div
															class="bg-surface-900 text-primary-500 flex h-full w-full items-center justify-center"
														>
															<IconImage class="h-6 w-6" aria-hidden="true" />
															<span class="sr-only">{asset.title || 'Photo unavailable'}</span>
														</div>
													{/if}
												</button>
											{/each}
										</div>
									{:else}
										<ul class="border-surface-800 m-0 list-none border-t p-0">
											{#each items as asset, idx (asset.id ?? `${asset.href ?? 'item'}-${idx}`)}
												<li class="border-surface-800 border-b" in:fade={{ duration: 160 }}>
													{#if asset.isUnavailable}
														<div
															aria-disabled="true"
															class="bg-surface-950 text-surface-300 flex min-h-11 items-center justify-between gap-3 rounded-none px-3 py-3 text-sm font-bold opacity-80"
														>
															<span class="flex min-w-0 items-center gap-3">
																<Icon
																	class="text-surface-400 h-4 w-4 shrink-0"
																	aria-hidden="true"
																/>
																<span class="truncate">{asset.title}</span>
															</span>
															<span
																class="border-surface-700 bg-surface-900 text-surface-300 shrink-0 rounded-none border px-2 py-0.5 text-[0.65rem] font-black tracking-[0.16em] uppercase"
															>
																Unavailable
															</span>
														</div>
													{:else}
														<a
															href={asset.href}
															target="_blank"
															rel="noopener noreferrer"
															class="text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex min-h-11 items-center justify-between gap-3 px-3 py-3 text-sm font-bold transition hover:no-underline"
														>
															<span class="flex min-w-0 items-center gap-3">
																<Icon class="h-4 w-4 shrink-0" aria-hidden="true" />
																<span class="truncate">{asset.title}</span>
															</span>
															<IconExternalLink class="h-4 w-4 shrink-0" aria-hidden="true" />
														</a>
													{/if}
												</li>
											{/each}
										</ul>
									{/if}
								{:else}
									<div class="border-surface-800 border p-4 text-sm opacity-75">
										No matching {bucket.label.toLowerCase()}.
									</div>
								{/if}
							</div>
						</div>
					{/if}
				{/each}
			</div>
		{:else}
			<div class="border-surface-800 bg-surface-900 border-2 p-5 text-sm">
				<p class="text-surface-50 m-0 font-bold">
					No preview matches for “{quickSearch.trim()}”.
				</p>
				<p class="text-surface-300 m-0 mt-1 text-xs">
					Submit Search to open the full shared assets page.
				</p>
			</div>
		{/if}
	</div>
{/if}

<!-- Native Photo Lightbox (inside .app-shell; never display: none before showModal()) -->
<dialog
	bind:this={lightboxDialogEl}
	aria-label={photoLightboxAssets[photoLightboxIndex]?.title || 'Photo preview'}
	oncancel={(event) => {
		event.preventDefault();
		event.stopPropagation();
		closePhotoLightbox();
	}}
	onclose={() => {
		if (photoLightboxOpen) closePhotoLightbox();
	}}
	onclick={(event) => {
		if (event.target === event.currentTarget) closePhotoLightbox();
	}}
	onkeydown={(event) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closePhotoLightbox();
			return;
		}
		if (event.key === 'ArrowLeft') previousPhoto();
		if (event.key === 'ArrowRight') nextPhoto();
	}}
	class="bg-surface-950 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-1.5rem)] w-[min(98vw,92rem)] flex-col overflow-hidden border-t-4 p-0 open:flex"
>
	{#if photoLightboxOpen && photoLightboxAssets.length}
		<div
			class="grid max-h-[calc(100dvh-1.5rem)] min-h-0 w-full flex-1 grid-rows-[auto_minmax(0,1fr)_auto] gap-3 p-4"
		>
			<div class="border-surface-800 flex items-center justify-between gap-4 border-b pb-3">
				<div class="text-primary-500 text-sm font-black tabular-nums" aria-live="polite">
					{photoLightboxIndex + 1} / {photoLightboxAssets.length}
				</div>
				<div class="flex items-center gap-2">
					<button
						type="button"
						class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1.5 border-2 px-3 py-2 text-xs font-black uppercase transition"
						onclick={() => (photoLightboxMode = photoLightboxMode === 'grid' ? 'single' : 'grid')}
					>
						{#if photoLightboxMode === 'grid'}
							<IconImage class="h-4 w-4" aria-hidden="true" />
							<span>Large</span>
						{:else}
							<IconLayoutGrid class="h-4 w-4" aria-hidden="true" />
							<span>Grid</span>
						{/if}
					</button>
					<button
						type="button"
						class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 flex h-11 min-h-11 w-11 min-w-11 cursor-pointer items-center justify-center"
						onclick={closePhotoLightbox}
						aria-label="Close lightbox"
					>
						<IconX class="h-5 w-5" aria-hidden="true" />
					</button>
				</div>
			</div>

			{#if photoLightboxMode === 'grid'}
				<div
					class="grid grid-cols-2 gap-3 overflow-auto p-1 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
				>
					{#each photoLightboxAssets as asset, index (asset.id ?? `${asset.href ?? 'grid'}-${index}`)}
						{@const gridSrc = photoTileUrl(asset.href)}
						<button
							type="button"
							aria-label={`Select ${asset.title}`}
							class="bg-surface-900 aspect-square min-h-11 min-w-11 cursor-pointer overflow-hidden border-2 {photoLightboxIndex ===
							index
								? 'border-primary-500'
								: 'border-surface-800'}"
							onclick={() => {
								photoLightboxIndex = index;
								photoLightboxMode = 'single';
							}}
						>
							{#if gridSrc && !failedImageUrls[gridSrc]}
								<img
									src={gridSrc}
									alt={asset.title}
									class="h-full w-full object-cover"
									loading="lazy"
									decoding="async"
									use:watchImageError={() => markImageFailed(gridSrc)}
								/>
							{:else}
								<div
									class="bg-surface-900 text-primary-500 flex h-full w-full items-center justify-center"
								>
									<IconImage class="h-6 w-6" aria-hidden="true" />
									<span class="sr-only">{asset.title || 'Photo unavailable'}</span>
								</div>
							{/if}
						</button>
					{/each}
				</div>
			{:else}
				{@const stageAsset = photoLightboxAssets[photoLightboxIndex]}
				{@const stageSrc = photoStageUrl(stageAsset?.href)}
				<div class="relative flex min-h-0 items-center justify-center">
					{#if stageSrc && !failedImageUrls[stageSrc]}
						<img
							src={stageSrc}
							alt={stageAsset?.title}
							class="max-h-[68dvh] w-full object-contain"
							use:watchImageError={() => markImageFailed(stageSrc)}
						/>
					{:else}
						<div
							class="bg-surface-900 border-surface-500 text-surface-300 flex h-64 w-full max-w-lg flex-col items-center justify-center gap-3 border-2 p-6 text-center"
							role="img"
							aria-label={stageAsset?.title || 'Photo unavailable'}
						>
							<IconImage class="text-primary-500 h-10 w-10" aria-hidden="true" />
							<span class="text-xs font-black tracking-[0.18em] uppercase">
								{stageAsset?.title || 'Photo unavailable'}
							</span>
						</div>
					{/if}
					{#if photoLightboxAssets.length > 1}
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 absolute top-1/2 left-2 flex h-11 min-h-11 w-11 min-w-11 -translate-y-1/2 cursor-pointer items-center justify-center"
							onclick={previousPhoto}
							aria-label="Previous image"
						>
							<IconChevronLeft class="h-5 w-5" aria-hidden="true" />
						</button>
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 absolute top-1/2 right-2 flex h-11 min-h-11 w-11 min-w-11 -translate-y-1/2 cursor-pointer items-center justify-center"
							onclick={nextPhoto}
							aria-label="Next image"
						>
							<IconChevronRight class="h-5 w-5" aria-hidden="true" />
						</button>
					{/if}
				</div>
			{/if}

			{#if photoLightboxAssets.length > 1}
				<div bind:this={lightboxThumbnailsEl} class="relative flex gap-2 overflow-x-auto pt-1">
					{#each photoLightboxAssets as asset, index (asset.id ?? `${asset.href ?? 'thumb'}-${index}`)}
						{@const thumbSrc = photoThumbUrl(asset.href)}
						<button
							type="button"
							class="bg-surface-900 h-14 w-14 shrink-0 cursor-pointer overflow-hidden border-2 {photoLightboxIndex ===
							index
								? 'border-primary-500 opacity-100'
								: 'border-surface-800 opacity-60 hover:opacity-100'}"
							onclick={() => (photoLightboxIndex = index)}
							aria-label={`Show image ${index + 1}`}
							aria-current={photoLightboxIndex === index ? 'true' : undefined}
						>
							{#if thumbSrc && !failedImageUrls[thumbSrc]}
								<img
									src={thumbSrc}
									alt={asset.title}
									class="h-full w-full object-cover"
									loading="lazy"
									use:watchImageError={() => markImageFailed(thumbSrc)}
								/>
							{:else}
								<div
									class="bg-surface-900 text-primary-500 flex h-full w-full items-center justify-center"
								>
									<IconImage class="h-4 w-4" aria-hidden="true" />
								</div>
							{/if}
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</dialog>
