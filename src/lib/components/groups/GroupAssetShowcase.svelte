<script>
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFile from '@lucide/svelte/icons/file';
	import IconFileImage from '@lucide/svelte/icons/file-image';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconFileVideo from '@lucide/svelte/icons/file-play';
	import IconImage from '@lucide/svelte/icons/image';
	import IconLayoutGrid from '@lucide/svelte/icons/layout-grid';
	import IconLink from '@lucide/svelte/icons/link';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { tick } from 'svelte';
	import { fade } from 'svelte/transition';
	import { resolveActiveThumbnailScrollLeft } from '#lib/groups/assets.js';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';

	/** @type {{ slug?: string, buckets?: Record<string, any>[] }} */
	let { slug = '', buckets = [] } = $props();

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

	const PANEL_KEYS = new Set(['links', 'files', 'all']);
	const DEFAULT_PREVIEW_COUNT = 3;
	const PHOTO_PREVIEW_COUNT = 12;

	let quickSearch = $state('');
	let hasInitializedSearch = $state(false);
	let photoLightboxOpen = $state(false);
	/** @type {Record<string, any>[]} */
	let photoLightboxAssets = $state([]);
	let photoLightboxIndex = $state(0);
	/** @type {'single' | 'grid'} */
	let photoLightboxMode = $state('single');

	/** @type {HTMLDialogElement | null} */
	let panelDialogEl = $state(null);
	/** @type {HTMLDialogElement | null} */
	let lightboxDialogEl = $state(null);
	/** @type {HTMLElement | null} */
	let lightboxThumbnailsEl = $state(null);
	/** @type {HTMLElement | null} */
	let panelTriggerEl = null;
	/** @type {HTMLElement | null} */
	let lightboxTriggerEl = null;
	let lastOpenPanelSlug = '';
	let isClosingPanel = false;

	const panel = $derived(
		(() => {
			const value = (page.url.searchParams.get('panel') || '').trim().toLowerCase();
			return PANEL_KEYS.has(value) ? value : '';
		})()
	);
	const panelQuery = $derived((page.url.searchParams.get('q') || '').trim());
	const openBucket = $derived(
		(() => {
			if (!panel || panel === 'all') return null;
			return buckets.find((bucket) => bucket.slug === panel) || null;
		})()
	);
	const hasOpenModal = $derived(
		Boolean(panel) || (photoLightboxOpen && photoLightboxAssets.length > 0)
	);

	$effect(() => {
		if (hasInitializedSearch) return;
		hasInitializedSearch = true;
		quickSearch = panelQuery;
	});

	$effect(() => {
		if (!panelDialogEl) return;
		if (panel) {
			if (
				!panelTriggerEl &&
				typeof document !== 'undefined' &&
				document.activeElement instanceof HTMLElement &&
				document.activeElement !== document.body &&
				!panelDialogEl.contains(document.activeElement) &&
				!lightboxDialogEl?.contains(document.activeElement)
			) {
				panelTriggerEl = document.activeElement;
			}
			lastOpenPanelSlug = panel;
			if (!panelDialogEl.open) {
				panelDialogEl.showModal();
			}
		} else if (panelDialogEl.open) {
			panelDialogEl.close();
		}
	});

	$effect(() => {
		if (!lightboxDialogEl) return;
		const shouldOpen = photoLightboxOpen && photoLightboxAssets.length > 0;
		if (shouldOpen) {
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

	function getFileIcon(asset) {
		const mime = (asset?.mime_type || '').toLowerCase();
		if (mime.startsWith('image/')) return IconFileImage;
		if (mime.startsWith('video/')) return IconFileVideo;
		if (mime === 'application/pdf') return IconFileText;
		return IconFile;
	}

	function formatFileName(fileName) {
		if (!fileName) return '';
		const name = fileName.split('/').pop() || fileName;
		if (name.length > 30) {
			return name.slice(0, 27) + '...';
		}
		return name;
	}

	function listBucketAssets(bucket) {
		if (bucket.slug === 'photos') return bucket.image_assets ?? [];
		if (bucket.slug === 'links') return bucket.link_assets ?? [];
		return bucket.assets ?? [];
	}

	function canonicalHref(bucketSlug) {
		return `/groups/${slug}/assets?bucket=${bucketSlug}`;
	}

	function panelHref(panelSlug) {
		const url = new URL(page.url.href);
		url.searchParams.set('panel', panelSlug);
		const trimmedQuery = quickSearch.trim();
		if (trimmedQuery) {
			url.searchParams.set('q', trimmedQuery);
		} else {
			url.searchParams.delete('q');
		}
		return `${url.pathname}${url.search}`;
	}

	function assetMatchesSearch(asset, query) {
		const q = (query || '').trim().toLowerCase();
		if (!q) return true;
		const haystack = [asset?.title, asset?.description, asset?.href, asset?.file_name]
			.filter(Boolean)
			.join(' ')
			.toLowerCase();
		return haystack.includes(q);
	}

	function filteredAssets(bucket, query) {
		return listBucketAssets(bucket).filter((asset) => assetMatchesSearch(asset, query));
	}

	function previewAssets(bucket) {
		const count = bucket.slug === 'photos' ? PHOTO_PREVIEW_COUNT : DEFAULT_PREVIEW_COUNT;
		return filteredAssets(bucket, quickSearch).slice(0, count);
	}

	/**
	 * @param {HTMLElement | null} savedTrigger
	 * @param {string} closedPanelSlug
	 */
	function restorePanelTriggerFocus(savedTrigger, closedPanelSlug) {
		if (typeof document === 'undefined') return;
		if (savedTrigger && savedTrigger.isConnected) {
			savedTrigger.focus({ preventScroll: true });
			return;
		}
		const fallbackSelector =
			closedPanelSlug && closedPanelSlug !== 'all'
				? `[data-panel-trigger="${closedPanelSlug}"]`
				: '[data-panel-trigger="all"], #resource-search';
		const fallback = document.querySelector(fallbackSelector);
		if (fallback instanceof HTMLElement) {
			fallback.focus({ preventScroll: true });
		}
	}

	async function closePanel() {
		if (isClosingPanel) return;
		isClosingPanel = true;
		const closedPanelSlug = panel || lastOpenPanelSlug;
		const savedTrigger = panelTriggerEl;
		panelTriggerEl = null;
		try {
			const url = new URL(page.url.href);
			url.searchParams.delete('panel');
			url.searchParams.delete('q');
			await goto(`${url.pathname}${url.search}`, { reset: false });
			await tick();
			if (panelDialogEl?.open) {
				panelDialogEl.close();
			}
			restorePanelTriggerFocus(savedTrigger, closedPanelSlug);
		} finally {
			isClosingPanel = false;
		}
	}

	/**
	 * @param {Event} event
	 */
	function handlePanelDialogCancel(event) {
		if (photoLightboxOpen) {
			event.preventDefault();
			event.stopPropagation();
			closePhotoLightbox();
			return;
		}
		event.preventDefault();
		void closePanel();
	}

	function handlePanelDialogClose() {
		if (panel && !isClosingPanel) {
			void closePanel();
		}
	}

	/**
	 * @param {MouseEvent} event
	 */
	async function openSearchPanel(event) {
		event.preventDefault();
		panelTriggerEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		const url = new URL(page.url.href);
		url.searchParams.set('panel', 'all');
		const query = quickSearch.trim();
		if (query) {
			url.searchParams.set('q', query);
		} else {
			url.searchParams.delete('q');
		}
		await goto(`${url.pathname}${url.search}`, { reset: false });
	}

	/**
	 * @param {MouseEvent} event
	 * @param {string} bucketSlug
	 */
	async function openBucketPanel(event, bucketSlug) {
		event.preventDefault();
		panelTriggerEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		await goto(panelHref(bucketSlug), { reset: false });
	}

	function hasAnyMatches(query) {
		return buckets.some((bucket) => filteredAssets(bucket, query).length > 0);
	}

	/**
	 * @param {Record<string, any>} bucket
	 * @param {{ index?: number, mode?: 'single' | 'grid', trigger?: EventTarget | null }} [options]
	 */
	function openPhotoLightbox(bucket, { index = 0, mode = 'single', trigger = null } = {}) {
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
</script>

{#if buckets.length}
	<section class="flex flex-col gap-6">
		<!-- Search Bar -->
		<div class="border-surface-50 flex flex-wrap border-[3px] sm:flex-nowrap">
			<div class="relative min-w-0 flex-1 basis-40">
				<IconSearch
					class="text-surface-400 pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2"
				/>
				<input
					id="resource-search"
					type="search"
					class="bg-surface-950 text-surface-50 placeholder:text-surface-400 min-h-11 w-full border-0 py-3 pr-4 pl-11 text-sm font-medium focus:outline-none pointer-coarse:text-base"
					placeholder="Search photos, links, and files..."
					bind:value={quickSearch}
				/>
			</div>
			<a
				href={panelHref('all')}
				data-panel-trigger="all"
				class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 inline-flex min-h-11 shrink-0 items-center gap-2 px-5 py-3 text-xs font-black tracking-[0.16em] uppercase transition hover:no-underline"
				onclick={openSearchPanel}
			>
				<span>Search</span>
				<IconArrowRight class="h-4 w-4" />
			</a>
		</div>

		<!-- Asset Buckets -->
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
									<Icon class="h-4 w-4" />
								</span>
								<span class="text-surface-50 text-base font-black uppercase">{bucket.label}</span>
							</div>
							{#if bucket.slug === 'photos'}
								<button
									type="button"
									class="text-primary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1.5 px-2 text-xs font-black tracking-[0.16em] uppercase"
									onclick={(event) =>
										openPhotoLightbox(bucket, { mode: 'grid', trigger: event.currentTarget })}
								>
									<span>View all</span>
									<IconArrowRight class="h-3.5 w-3.5" />
								</button>
							{:else}
								<a
									href={panelHref(bucket.slug)}
									data-panel-trigger={bucket.slug}
									class="text-primary-500 hover:text-surface-50 inline-flex min-h-11 min-w-11 items-center gap-1.5 px-2 text-xs font-black tracking-[0.16em] uppercase hover:no-underline"
									onclick={(event) => openBucketPanel(event, bucket.slug)}
								>
									<span>View all</span>
									<IconArrowRight class="h-3.5 w-3.5" />
								</a>
							{/if}
						</div>

						<!-- Bucket Content -->
						<div>
							{#if items.length}
								{#if bucket.slug === 'photos'}
									<div class="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
										{#each items as asset, index (asset.href ?? index)}
											{@const tileSrc = photoTileUrl(asset.href)}
											<button
												type="button"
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
										{#each items as asset, idx (asset.id ?? (asset.href || idx))}
											<li class="border-surface-800 border-b" in:fade={{ duration: 160 }}>
												{#if asset.isUnavailable}
													<div
														aria-disabled="true"
														class="bg-surface-950 text-surface-300 flex items-center justify-between gap-3 rounded-none px-3 py-3 text-sm font-bold opacity-80"
													>
														<span class="flex min-w-0 items-center gap-3">
															<Icon class="text-surface-400 h-4 w-4 shrink-0" />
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
															<Icon class="h-4 w-4 shrink-0" />
															<span class="truncate">{asset.title}</span>
														</span>
														<IconExternalLink class="h-4 w-4 shrink-0" />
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
	</section>
{/if}

<!-- Resources Modal (native <dialog> inside .app-shell; never display: none before showModal()) -->
<dialog
	bind:this={panelDialogEl}
	aria-label="Group resources"
	oncancel={handlePanelDialogCancel}
	onclose={handlePanelDialogClose}
	onclick={(event) => {
		if (event.target === event.currentTarget) void closePanel();
	}}
	onkeydown={(event) => {
		if (event.key === 'Escape' && !photoLightboxOpen) {
			event.preventDefault();
			void closePanel();
		}
	}}
	class="bg-surface-950 text-surface-50 border-primary-500 backdrop:bg-surface-950/80 m-auto max-h-[calc(100dvh-2rem)] w-[min(92vw,48rem)] flex-col overflow-hidden border-t-4 p-0 open:flex"
>
	{#if panel}
		<div
			class="grid max-h-[calc(100dvh-2rem)] min-h-0 w-full flex-1 grid-rows-[auto_minmax(0,1fr)]"
		>
			<!-- Modal Header -->
			<div class="border-surface-800 flex items-center justify-between gap-4 border-b-2 p-5">
				<div class="flex min-w-0 items-center gap-3">
					{#if openBucket}
						{@const Icon = iconForBucket(openBucket.slug)}
						<div
							class="bg-primary-500 text-surface-950 flex h-10 w-10 shrink-0 items-center justify-center"
						>
							<Icon class="h-5 w-5" />
						</div>
					{/if}
					<div class="min-w-0">
						<h3 class="text-surface-50! m-0 text-xl font-black uppercase">
							{panel === 'all' ? 'Search Results' : openBucket?.label || 'Resources'}
						</h3>
						{#if panelQuery || quickSearch}
							<p class="text-surface-300 m-0 text-xs">
								{filteredAssets(openBucket || buckets[0], panelQuery || quickSearch).length} results for
								"{panelQuery || quickSearch}"
							</p>
						{/if}
					</div>
				</div>
				<div class="flex shrink-0 items-center gap-2">
					{#if panel !== 'all' && openBucket}
						<a
							href={canonicalHref(openBucket.slug)}
							class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 items-center gap-1.5 border-2 px-3 py-2 text-xs font-black uppercase transition hover:no-underline"
						>
							<IconExternalLink class="h-4 w-4" />
							<span>Open page</span>
						</a>
					{/if}
					<button
						type="button"
						class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 flex h-11 min-h-11 w-11 min-w-11 cursor-pointer items-center justify-center transition"
						onclick={closePanel}
						aria-label="Close modal"
					>
						<IconX class="h-5 w-5" />
					</button>
				</div>
			</div>

			<!-- Modal Body -->
			<div class="overflow-auto p-5">
				{#if panel === 'all'}
					{#if hasAnyMatches(panelQuery || quickSearch)}
						<div class="flex flex-col gap-6">
							{#each buckets as bucket (bucket.slug)}
								{@const matches = filteredAssets(bucket, panelQuery || quickSearch)}
								{@const Icon = iconForBucket(bucket.slug)}
								{#if matches.length}
									<div class="flex flex-col gap-3" in:fade={{ duration: 170 }}>
										<div class="border-surface-800 flex items-center justify-between border-b pb-2">
											<div class="flex items-center gap-2">
												<Icon class="text-primary-500 h-4 w-4" />
												<span class="text-sm font-black uppercase">{bucket.label}</span>
											</div>
											<span class="text-tertiary-500 text-xs font-black tabular-nums">
												{matches.length}
											</span>
										</div>
										<div class="flex flex-col gap-2">
											{#each matches as asset, idx (asset.id ?? (asset.href || idx))}
												{@const FileIcon = getFileIcon(asset)}
												{#if asset.isUnavailable}
													<div
														aria-disabled="true"
														class="bg-surface-950 border-surface-800 text-surface-300 flex items-center gap-3 rounded-none border p-3 opacity-80"
														in:fade={{ duration: 170 }}
													>
														<div
															class="bg-surface-900 text-surface-400 border-surface-800 flex h-10 w-10 shrink-0 items-center justify-center rounded-none border"
														>
															<FileIcon class="h-5 w-5" />
														</div>
														<div class="min-w-0 flex-1">
															<div class="truncate text-sm font-black">{asset.title}</div>
															{#if asset.file_name}
																<div class="text-xs opacity-75">
																	{formatFileName(asset.file_name)}
																</div>
															{/if}
															{#if asset.description}
																<div class="mt-1 line-clamp-2 text-xs opacity-80">
																	{asset.description}
																</div>
															{/if}
														</div>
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
														class="border-surface-800 text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex min-h-11 items-center gap-3 border p-3 transition hover:no-underline"
														in:fade={{ duration: 170 }}
													>
														<div
															class="bg-secondary-500 text-surface-50 flex h-10 w-10 shrink-0 items-center justify-center"
														>
															<FileIcon class="h-5 w-5" />
														</div>
														<div class="min-w-0 flex-1">
															<div class="truncate text-sm font-black">{asset.title}</div>
															{#if asset.file_name}
																<div class="text-xs opacity-75">
																	{formatFileName(asset.file_name)}
																</div>
															{/if}
															{#if asset.description}
																<div class="mt-1 line-clamp-2 text-xs opacity-80">
																	{asset.description}
																</div>
															{/if}
														</div>
													</a>
												{/if}
											{/each}
										</div>
									</div>
								{/if}
							{/each}
						</div>
					{:else}
						<div class="flex flex-col items-center justify-center py-12 text-center">
							<IconSearch class="text-primary-500 mb-3 h-10 w-10" />
							<p class="m-0 text-sm font-black uppercase">No results found</p>
							<p class="text-surface-300 m-0 mt-1 text-xs">Try a different search term</p>
						</div>
					{/if}
				{:else if openBucket}
					{@const matches = filteredAssets(openBucket, panelQuery || quickSearch)}
					{#if openBucket.slug === 'photos'}
						<div class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
							{#each matches as asset, idx (asset.href ?? idx)}
								{@const tileSrc = photoTileUrl(asset.href)}
								<button
									type="button"
									class="group bg-surface-900 border-surface-800 hover:border-primary-500 relative aspect-square min-h-11 min-w-11 cursor-pointer overflow-hidden border-2"
									onclick={(event) => {
										lightboxTriggerEl =
											event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
										photoLightboxAssets = matches;
										photoLightboxIndex = matches.indexOf(asset);
										photoLightboxMode = 'single';
										photoLightboxOpen = true;
									}}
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
										>
											<IconImage class="h-6 w-6" />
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
						<div class="flex flex-col gap-2">
							{#each matches as asset, idx (asset.id ?? (asset.href || idx))}
								{@const FileIcon = getFileIcon(asset)}
								{#if asset.isUnavailable}
									<div
										aria-disabled="true"
										class="bg-surface-950 border-surface-800 text-surface-300 flex items-center gap-4 rounded-none border p-4 opacity-80"
									>
										<div
											class="bg-surface-900 text-surface-400 border-surface-800 flex h-12 w-12 shrink-0 items-center justify-center rounded-none border"
										>
											<FileIcon class="h-6 w-6" />
										</div>
										<div class="min-w-0 flex-1">
											<div class="text-base font-black">{asset.title}</div>
											{#if asset.file_name}
												<div class="text-xs opacity-75">{formatFileName(asset.file_name)}</div>
											{/if}
											{#if asset.description}
												<div class="mt-1 line-clamp-2 text-xs opacity-80">{asset.description}</div>
											{/if}
										</div>
										<span
											class="border-surface-700 bg-surface-900 text-surface-300 shrink-0 rounded-none border px-2.5 py-1 text-[0.68rem] font-black tracking-[0.16em] uppercase"
										>
											Unavailable
										</span>
									</div>
								{:else}
									<a
										href={asset.href}
										target="_blank"
										rel="noopener noreferrer"
										class="border-surface-800 text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex min-h-11 items-center gap-4 border p-4 transition hover:no-underline"
									>
										<div
											class="bg-secondary-500 text-surface-50 flex h-12 w-12 shrink-0 items-center justify-center"
										>
											<FileIcon class="h-6 w-6" />
										</div>
										<div class="min-w-0 flex-1">
											<div class="text-base font-black">{asset.title}</div>
											{#if asset.file_name}
												<div class="text-xs opacity-75">{formatFileName(asset.file_name)}</div>
											{/if}
											{#if asset.description}
												<div class="mt-1 line-clamp-2 text-xs opacity-80">{asset.description}</div>
											{/if}
										</div>
										<IconExternalLink class="h-4 w-4 shrink-0" />
									</a>
								{/if}
							{/each}
						</div>
					{/if}
				{/if}
			</div>
		</div>
	{/if}
</dialog>

<!-- Photo Lightbox (native <dialog> inside .app-shell; stacked Escape closes lightbox first) -->
<dialog
	bind:this={lightboxDialogEl}
	aria-label={photoLightboxAssets[photoLightboxIndex]?.title || 'Photo viewer'}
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
				<div class="text-primary-500 text-sm font-black tabular-nums">
					{photoLightboxIndex + 1} / {photoLightboxAssets.length}
				</div>
				<div class="flex items-center gap-2">
					<button
						type="button"
						class="border-surface-50 text-surface-50 hover:bg-primary-500 hover:border-primary-500 hover:text-surface-950 inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1.5 border-2 px-3 py-2 text-xs font-black uppercase transition"
						onclick={() => (photoLightboxMode = photoLightboxMode === 'grid' ? 'single' : 'grid')}
					>
						{#if photoLightboxMode === 'grid'}
							<IconImage class="h-4 w-4" />
							<span>Large</span>
						{:else}
							<IconLayoutGrid class="h-4 w-4" />
							<span>Grid</span>
						{/if}
					</button>
					<button
						type="button"
						class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 flex h-11 min-h-11 w-11 min-w-11 cursor-pointer items-center justify-center"
						onclick={closePhotoLightbox}
						aria-label="Close lightbox"
					>
						<IconX class="h-5 w-5" />
					</button>
				</div>
			</div>

			{#if photoLightboxMode === 'grid'}
				<div
					class="grid grid-cols-2 gap-3 overflow-auto p-1 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
				>
					{#each photoLightboxAssets as asset, index (asset.href ?? index)}
						{@const gridSrc = photoTileUrl(asset.href)}
						<button
							type="button"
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
							class="h-full w-full object-contain"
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
							<IconChevronLeft class="h-5 w-5" />
						</button>
						<button
							type="button"
							class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 absolute top-1/2 right-2 flex h-11 min-h-11 w-11 min-w-11 -translate-y-1/2 cursor-pointer items-center justify-center"
							onclick={nextPhoto}
							aria-label="Next image"
						>
							<IconChevronRight class="h-5 w-5" />
						</button>
					{/if}
				</div>
			{/if}

			{#if photoLightboxAssets.length > 1}
				<div bind:this={lightboxThumbnailsEl} class="relative flex gap-2 overflow-x-auto pt-1">
					{#each photoLightboxAssets as asset, index (asset.href ?? index)}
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
