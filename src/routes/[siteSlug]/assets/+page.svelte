<script>
	import { onMount, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconFolderOpen from '@lucide/svelte/icons/folder-open';
	import IconLink from '@lucide/svelte/icons/link';
	import IconSearch from '@lucide/svelte/icons/search';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import { buildShallowReplaceGotoOptions } from '#lib/client/navigationCore.js';
	import {
		cleanGroupAssetSearchQuery,
		filterGroupAssetsByQuery,
		parseGroupAssetSearchParams
	} from '#lib/groups/assets';
	import { optimizedImageUrl, watchImageError } from '#lib/media/optimized';
	import { sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';
	import {
		applyMicrositeResourceFilterUrlState,
		buildMicrositeChildHref,
		isSameOriginMicrositeHref,
		normalizeMicrositeResourcePanel,
		parseMicrositeResourceFilterState
	} from '#lib/microsites/capabilities';
	import { fade } from 'svelte/transition';

	/** @type {Record<string, any>} */
	let { data } = $props();

	const ALLOWED_MICROSITE_PANELS = ['all', 'files', 'links'];

	const site = $derived(data.site);
	const basePath = $derived(data.basePath ?? site?.basePath ?? '');
	const group = $derived(site.group);
	const assetsBaseHref = $derived(buildMicrositeChildHref(basePath, '/assets'));
	const sanitizedLogoUrl = $derived(sanitizeStorageMediaUrl(group?.logo_url));
	const logoImageHref = $derived(optimizedImageUrl(sanitizedLogoUrl, { width: 128, quality: 58 }));
	let failedLogoHref = $state('');
	const showLogoImage = $derived(
		Boolean(sanitizedLogoUrl && logoImageHref && failedLogoHref !== logoImageHref)
	);
	const pageStyleClass = $derived(
		`hero-mode-${site.siteConfig?.hero_style || 'immersive'} panel-${site.siteConfig?.panel_style || 'glass'} tone-${site.siteConfig?.panel_tone || 'surface'}`
	);

	/**
	 * @param {{ get: (name: string) => string | null } | URLSearchParams | string | null | undefined} searchInput
	 * @returns {{ panel: 'all' | 'files' | 'links'; query: string }}
	 */
	function parseFilterFromSearch(searchInput) {
		const params =
			typeof searchInput === 'string'
				? new URLSearchParams(searchInput)
				: (searchInput ?? undefined);
		const parsedBucketOrPanel = parseGroupAssetSearchParams(params, {
			defaultCategory: 'all',
			allowedCategories: ALLOWED_MICROSITE_PANELS
		});
		if (parsedBucketOrPanel.hasExplicitCategory || parsedBucketOrPanel.q) {
			return {
				panel: normalizeMicrositeResourcePanel(parsedBucketOrPanel.category),
				query: parsedBucketOrPanel.q
			};
		}
		return parseMicrositeResourceFilterState(searchInput);
	}

	const initialFilterState = untrack(() => {
		const rawServerPanel = data?.initialPanel ?? data?.category;
		const rawServerQuery = data?.initialQuery ?? data?.q;
		if (rawServerPanel !== undefined || rawServerQuery !== undefined) {
			return {
				panel: normalizeMicrositeResourcePanel(rawServerPanel),
				query: cleanGroupAssetSearchQuery(rawServerQuery)
			};
		}
		try {
			return parseFilterFromSearch(page.url?.searchParams);
		} catch {
			return { panel: /** @type {'all' | 'files' | 'links'} */ ('all'), query: '' };
		}
	});

	let searchQuery = $state(initialFilterState.query);
	/** @type {'all' | 'files' | 'links'} */
	let activePanel = $state(initialFilterState.panel);

	$effect(() => {
		const rawServerPanel = data?.initialPanel ?? data?.category;
		const rawServerQuery = data?.initialQuery ?? data?.q;
		const serverPanel =
			rawServerPanel !== undefined ? normalizeMicrositeResourcePanel(rawServerPanel) : undefined;
		const serverQuery =
			rawServerQuery !== undefined ? cleanGroupAssetSearchQuery(rawServerQuery) : undefined;
		if (serverPanel !== undefined) {
			activePanel = serverPanel;
		}
		if (serverQuery !== undefined) {
			searchQuery = serverQuery;
		}
	});

	/**
	 * @param {{ panel?: 'all' | 'files' | 'links'; query?: string }} [next]
	 */
	function syncFilterUrl({ panel = activePanel, query = searchQuery } = {}) {
		if (typeof window === 'undefined') return;
		const nextUrl = applyMicrositeResourceFilterUrlState(window.location.href, {
			panel,
			query
		});
		nextUrl.searchParams.delete('bucket');
		if (nextUrl.href === window.location.href) return;
		Promise.resolve(goto(nextUrl, buildShallowReplaceGotoOptions({}))).catch(() => {});
		if (window.location.href !== nextUrl.href && window.history?.replaceState) {
			window.history.replaceState(window.history.state, '', nextUrl.toString());
		}
	}

	/**
	 * @param {'all' | 'files' | 'links'} nextPanel
	 */
	function setPanel(nextPanel) {
		const normalizedPanel = normalizeMicrositeResourcePanel(nextPanel);
		activePanel = normalizedPanel;
		syncFilterUrl({ panel: normalizedPanel, query: searchQuery });
	}

	function handleSearchInput() {
		syncFilterUrl({ panel: activePanel, query: searchQuery });
	}

	/**
	 * @param {SubmitEvent} event
	 */
	function handleSearchSubmit(event) {
		event.preventDefault();
		syncFilterUrl({ panel: activePanel, query: searchQuery });
	}

	function clearSearch() {
		searchQuery = '';
		syncFilterUrl({ panel: activePanel, query: '' });
	}

	onMount(() => {
		const syncFromLocation = () => {
			const parsed = parseFilterFromSearch(window.location.search);
			activePanel = parsed.panel;
			searchQuery = parsed.query;
		};
		syncFromLocation();
		window.addEventListener('popstate', syncFromLocation);
		return () => {
			window.removeEventListener('popstate', syncFromLocation);
		};
	});

	const IMAGE_EXTENSIONS = /\.(avif|bmp|gif|heic|heif|ico|jpe?g|jfif|png|svg|webp)$/i;

	function getAssetName(asset) {
		return (asset?.file_name || asset?.title || asset?.href || '').toLowerCase();
	}

	function isImageAsset(asset) {
		const mime = String(asset?.mime_type || '').toLowerCase();
		if (mime.startsWith('image/')) return true;
		return IMAGE_EXTENSIONS.test(getAssetName(asset));
	}

	function isPdfAsset(asset) {
		const mime = String(asset?.mime_type || '').toLowerCase();
		if (mime === 'application/pdf') return true;
		return /\.pdf(?:$|[?#])/i.test(String(asset?.file_name || asset?.href || ''));
	}

	function normalizeAssets(buckets) {
		const links = [];
		const files = [];

		for (const bucket of buckets || []) {
			for (const asset of bucket?.link_assets || []) {
				links.push({ ...asset, bucketName: bucket?.name || bucket?.label || 'Links' });
			}

			for (const asset of bucket?.file_assets || []) {
				if (!isImageAsset(asset)) {
					files.push({ ...asset, bucketName: bucket?.name || bucket?.label || 'Files' });
				}
			}
		}

		const sortByTitle = (a, b) => String(a?.title || '').localeCompare(String(b?.title || ''));
		links.sort(sortByTitle);
		files.sort(sortByTitle);

		return { links, files };
	}

	function getCurrentOrigin() {
		try {
			if (page.url?.origin) return page.url.origin;
		} catch {
			// Fallback when rendered outside SvelteKit page state context
		}
		try {
			if (site?.siteUrl) return new URL(site.siteUrl).origin;
		} catch {
			// Ignore malformed siteUrl
		}
		return 'https://3fp.org';
	}

	/**
	 * @param {any} href
	 */
	function shouldOpenInCurrentTab(href) {
		return isSameOriginMicrositeHref(href, {
			basePath,
			origin: getCurrentOrigin()
		});
	}

	/**
	 * @param {'all' | 'files' | 'links'} panel
	 */
	function buildFilterHref(panel) {
		const assetsPath = buildMicrositeChildHref(basePath, '/assets');
		const nextUrl = applyMicrositeResourceFilterUrlState(`https://3fp.org${assetsPath}`, {
			panel,
			query: searchQuery
		});
		return `${nextUrl.pathname}${nextUrl.search}`;
	}

	const normalized = $derived(normalizeAssets(site.assetBuckets));
	const filteredLinks = $derived(filterGroupAssetsByQuery(normalized.links, searchQuery));
	const filteredFiles = $derived(filterGroupAssetsByQuery(normalized.files, searchQuery));
	const totalCount = $derived(normalized.links.length + normalized.files.length);
	const hasSearchQuery = $derived(Boolean(searchQuery.trim()));
	const showLinksSection = $derived(
		(activePanel === 'all' || activePanel === 'links') && filteredLinks.length > 0
	);
	const showFilesSection = $derived(
		(activePanel === 'all' || activePanel === 'files') && filteredFiles.length > 0
	);
	const hasVisibleResults = $derived(showLinksSection || showFilesSection);
</script>

<PageTitle
	title="Resources"
	context={site?.siteConfig?.site_title || group?.name || 'Cycling Group'}
	separator=" — "
/>

<div class="microsite-page mx-auto max-w-7xl {pageStyleClass} pb-14">
	<section class="mx-auto w-full max-w-5xl px-4 pt-6 md:px-6" in:fade={{ duration: 220 }}>
		<div class="resource-hero rounded-2xl p-5 sm:p-6">
			<div class="flex items-start gap-4">
				{#if showLogoImage}
					<img
						src={logoImageHref}
						alt="{group.name} logo"
						class="ring-surface-50/10 h-14 w-14 flex-shrink-0 rounded-xl object-cover shadow-lg ring-2"
						decoding="async"
						use:watchImageError={() => (failedLogoHref = logoImageHref)}
					/>
				{:else}
					<div
						class="hero-logo-placeholder flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-xl"
					>
						<IconFolderOpen class="text-surface-50/80 h-7 w-7" aria-hidden="true" />
					</div>
				{/if}

				<div class="min-w-0">
					<div class="mb-1.5 flex flex-wrap items-center gap-2">
						<span
							class="chip preset-filled-secondary-500 text-[0.65rem] font-semibold tracking-[0.2em] uppercase"
							>Resources</span
						>
						<span class="hero-meta">{totalCount} items</span>
					</div>
					<h1 class="hero-title">Useful links and files</h1>
					<p class="hero-copy">
						Find official links and downloadable files shared by {site.siteConfig.site_title ||
							group.name}.
					</p>
				</div>
			</div>
		</div>
	</section>

	<section class="mx-auto w-full max-w-5xl px-4 py-5 md:px-6">
		<div class="glass-card border-surface-500/20 rounded-2xl border p-4">
			<form method="GET" action={assetsBaseHref} onsubmit={handleSearchSubmit}>
				{#if activePanel !== 'all'}
					<input type="hidden" name="panel" value={activePanel} />
				{/if}
				<div class="search-shell flex min-h-11 items-center rounded-xl border px-3.5">
					<IconSearch class="search-icon h-4.5 w-4.5 shrink-0" aria-hidden="true" />
					<label class="sr-only" for="assets-search">Search links and files</label>
					<input
						id="assets-search"
						name="q"
						type="search"
						placeholder="Search links and files..."
						bind:value={searchQuery}
						oninput={handleSearchInput}
						class="search-input focus-visible:outline-primary-500 min-h-11 w-full border-0 bg-transparent px-3 py-2.5 text-base focus:ring-0 focus-visible:outline-2 focus-visible:-outline-offset-2"
					/>
					{#if searchQuery}
						<button
							type="button"
							onclick={clearSearch}
							class="clear-search-btn min-h-11 shrink-0 rounded-lg px-2.5 text-xs font-semibold transition-colors"
						>
							Clear
						</button>
					{/if}
				</div>
			</form>

			<div
				class="mt-3 flex flex-wrap items-center gap-2"
				role="group"
				aria-label="Filter resources by type"
			>
				<button
					type="button"
					aria-pressed={activePanel === 'all'}
					onclick={() => setPanel('all')}
					class="filter-pill min-h-11 rounded-full border px-4 text-xs font-semibold transition-colors"
					class:filter-pill-active={activePanel === 'all'}
				>
					All ({totalCount})
				</button>
				<button
					type="button"
					aria-pressed={activePanel === 'files'}
					onclick={() => setPanel('files')}
					class="filter-pill min-h-11 rounded-full border px-4 text-xs font-semibold transition-colors"
					class:filter-pill-active={activePanel === 'files'}
				>
					Files ({normalized.files.length})
				</button>
				<button
					type="button"
					aria-pressed={activePanel === 'links'}
					onclick={() => setPanel('links')}
					class="filter-pill min-h-11 rounded-full border px-4 text-xs font-semibold transition-colors"
					class:filter-pill-active={activePanel === 'links'}
				>
					Links ({normalized.links.length})
				</button>
			</div>
		</div>
	</section>

	<section class="mx-auto w-full max-w-5xl space-y-5 px-4 pb-8 md:px-6">
		{#if showLinksSection}
			<div class="glass-card border-surface-500/20 rounded-2xl border p-4 sm:p-5">
				<div class="section-head">
					<div class="section-title-wrap">
						<div class="icon-badge link-badge">
							<IconLink class="h-4.5 w-4.5" aria-hidden="true" />
						</div>
						<h2 class="section-title">Links</h2>
					</div>
					<span class="section-count">
						{hasSearchQuery
							? `${filteredLinks.length} of ${normalized.links.length}`
							: filteredLinks.length}
					</span>
				</div>
				<div class="mt-3 space-y-2.5">
					{#each filteredLinks as asset, index (asset.id ?? `${asset.href ?? asset.title ?? 'link'}-${index}`)}
						{@const sameOrigin = shouldOpenInCurrentTab(asset.href)}
						<a
							href={asset.href}
							target={sameOrigin ? undefined : '_blank'}
							rel={sameOrigin ? undefined : 'noopener noreferrer'}
							class="resource-row link-row"
							data-scroll-reveal="stagger"
						>
							<div class="min-w-0 flex-1">
								<h3 class="resource-title">{asset.title}</h3>
								{#if asset.description}
									<AutoLinkText
										text={asset.description}
										plainText
										{basePath}
										className="resource-subtext block line-clamp-2 text-sm"
									/>
								{/if}
							</div>
							{#if sameOrigin}
								<IconArrowRight class="resource-action h-4 w-4" aria-hidden="true" />
							{:else}
								<IconExternalLink class="resource-action h-4 w-4" aria-hidden="true" />
							{/if}
						</a>
					{/each}
				</div>
			</div>
		{/if}

		{#if showFilesSection}
			<div class="glass-card border-surface-500/20 rounded-2xl border p-4 sm:p-5">
				<div class="section-head">
					<div class="section-title-wrap">
						<div class="icon-badge file-badge">
							<IconFileText class="h-4.5 w-4.5" aria-hidden="true" />
						</div>
						<h2 class="section-title">Files</h2>
					</div>
					<span class="section-count">
						{hasSearchQuery
							? `${filteredFiles.length} of ${normalized.files.length}`
							: filteredFiles.length}
					</span>
				</div>
				<div class="mt-3 space-y-2.5">
					{#each filteredFiles as asset, index (asset.id ?? `${asset.href ?? asset.title ?? 'file'}-${index}`)}
						{#if asset.isUnavailable}
							<div
								aria-disabled="true"
								class="resource-row file-row file-row-unavailable"
								data-scroll-reveal="stagger"
							>
								<div class="min-w-0 flex-1">
									<div class="flex flex-wrap items-center justify-between gap-2">
										<h3 class="resource-title resource-title-unavailable">{asset.title}</h3>
										<span class="unavailable-badge">Unavailable</span>
									</div>
									{#if asset.description}
										<AutoLinkText
											text={asset.description}
											plainText
											{basePath}
											className="resource-subtext resource-subtext-unavailable mt-0.5 block line-clamp-2 text-sm"
										/>
									{/if}
									<p
										class="resource-subtext resource-subtext-unavailable mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs"
									>
										{#if asset.file_name}
											<span>{asset.file_name}</span>
										{/if}
										{#if asset.sizeLabel}
											<span>{asset.sizeLabel}</span>
										{/if}
										{#if asset.createdLabel}
											<span>{asset.createdLabel}</span>
										{/if}
										{#if asset.bucketName}
											<span>{asset.bucketName}</span>
										{/if}
									</p>
								</div>
							</div>
						{:else}
							<a
								href={asset.href}
								target="_blank"
								rel="noopener noreferrer"
								class="resource-row file-row sm:items-center"
								data-scroll-reveal="stagger"
							>
								<div class="min-w-0 flex-1">
									<h3 class="resource-title">{asset.title}</h3>
									{#if asset.description}
										<AutoLinkText
											text={asset.description}
											plainText
											{basePath}
											className="resource-subtext mt-0.5 block line-clamp-2 text-sm"
										/>
									{/if}
									<p class="resource-subtext mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
										{#if asset.file_name}
											<span>{asset.file_name}</span>
										{/if}
										{#if asset.sizeLabel}
											<span>{asset.sizeLabel}</span>
										{/if}
										{#if asset.createdLabel}
											<span>{asset.createdLabel}</span>
										{/if}
										{#if asset.bucketName}
											<span>{asset.bucketName}</span>
										{/if}
									</p>
								</div>
								<span
									class="file-action-label inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold sm:text-sm"
								>
									<IconFileText class="h-4 w-4" aria-hidden="true" />
									<span>{isPdfAsset(asset) ? 'Open PDF' : 'Open file'}</span>
								</span>
							</a>
						{/if}
					{/each}
				</div>
			</div>
		{/if}

		{#if !hasVisibleResults}
			<div class="glass-card border-surface-500/20 rounded-2xl border p-12 text-center">
				<div
					class="bg-surface-500/12 mx-auto flex h-16 w-16 items-center justify-center rounded-full"
				>
					<IconFolderOpen class="text-surface-700-200 h-7 w-7" aria-hidden="true" />
				</div>
				<h2 class="text-surface-950-50 mt-4 text-xl font-bold">
					{hasSearchQuery || activePanel !== 'all' ? 'No matching resources' : 'No resources yet'}
				</h2>
				<p class="text-surface-700-300 mt-2 text-sm">
					{hasSearchQuery
						? 'Try a different search term or switch resource filters.'
						: activePanel !== 'all'
							? 'No items in this filter yet. Switch back to All to browse every shared resource.'
							: 'Links and files will appear here once they are added.'}
				</p>
			</div>
		{/if}

		{#if activePanel === 'files' && hasSearchQuery && filteredLinks.length > 0}
			<div class="pt-1 text-center">
				<a
					href={buildFilterHref('links')}
					onclick={(event) => {
						event.preventDefault();
						setPanel('links');
					}}
					class="cross-panel-link text-sm font-medium underline underline-offset-4 transition-colors"
				>
					Show {filteredLinks.length} matching {filteredLinks.length === 1
						? `page link in Links (${filteredLinks[0].title})`
						: 'page links in Links'}
				</a>
			</div>
		{:else if activePanel === 'links' && hasSearchQuery && filteredFiles.length > 0}
			<div class="pt-1 text-center">
				<a
					href={buildFilterHref('files')}
					onclick={(event) => {
						event.preventDefault();
						setPanel('files');
					}}
					class="cross-panel-link text-sm font-medium underline underline-offset-4 transition-colors"
				>
					Show {filteredFiles.length} matching {filteredFiles.length === 1
						? `file in Files (${filteredFiles[0].title})`
						: 'files in Files'}
				</a>
			</div>
		{/if}
	</section>
</div>

<style>
	.resource-hero {
		background: color-mix(in oklab, var(--color-primary-500) 8%, var(--color-surface-50) 92%);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 24%, transparent);
		backdrop-filter: blur(16px);
		-webkit-backdrop-filter: blur(16px);
	}

	:global([data-color-mode='dark']) .resource-hero {
		background: color-mix(in oklab, var(--color-primary-500) 14%, var(--color-surface-950) 86%);
		border-color: color-mix(in oklab, var(--color-primary-400) 26%, transparent);
	}

	.hero-logo-placeholder {
		background: linear-gradient(135deg, var(--color-primary-500), var(--color-secondary-500));
	}

	.hero-title {
		color: color-mix(in oklab, var(--color-surface-950) 92%, transparent);
		font-size: clamp(1.35rem, 2.2vw, 1.8rem);
		font-weight: 800;
		line-height: 1.2;
	}

	.hero-copy {
		margin-top: 0.35rem;
		color: color-mix(in oklab, var(--color-surface-950) 68%, transparent);
		font-size: 0.95rem;
	}

	.hero-meta {
		color: color-mix(in oklab, var(--color-surface-950) 64%, transparent);
		font-size: 0.77rem;
		font-weight: 600;
	}

	:global([data-color-mode='dark']) .hero-title {
		color: color-mix(in oklab, var(--color-surface-50) 95%, transparent);
	}

	:global([data-color-mode='dark']) .hero-copy,
	:global([data-color-mode='dark']) .hero-meta {
		color: color-mix(in oklab, var(--color-surface-50) 72%, transparent);
	}

	.glass-card {
		background: color-mix(in oklab, var(--color-surface-50) 80%, transparent);
		backdrop-filter: blur(18px);
		-webkit-backdrop-filter: blur(18px);
	}

	:global([data-color-mode='dark']) .glass-card {
		background: color-mix(in oklab, var(--color-surface-950) 84%, transparent);
	}

	.search-shell {
		border-color: color-mix(in oklab, var(--color-surface-500) 24%, transparent);
		background: color-mix(in oklab, var(--color-surface-50) 88%, transparent);
		transition:
			border-color 160ms ease,
			box-shadow 160ms ease;
	}

	.search-shell:focus-within {
		border-color: var(--color-primary-500);
		box-shadow: 0 0 0 2px color-mix(in oklab, var(--color-primary-500) 24%, transparent);
	}

	.search-input {
		color: color-mix(in oklab, var(--color-surface-950) 90%, transparent);
	}

	.search-input::-webkit-search-cancel-button {
		-webkit-appearance: none;
		appearance: none;
		display: none;
	}

	.search-input::placeholder {
		color: color-mix(in oklab, var(--color-surface-950) 66%, transparent);
	}

	.search-icon {
		color: color-mix(in oklab, var(--color-surface-950) 66%, transparent);
	}

	.clear-search-btn {
		color: color-mix(in oklab, var(--color-surface-950) 68%, transparent);
	}

	.clear-search-btn:hover {
		background: color-mix(in oklab, var(--color-primary-500) 10%, transparent);
		color: color-mix(in oklab, var(--color-surface-950) 92%, transparent);
	}

	:global([data-color-mode='dark']) .search-shell {
		background: color-mix(in oklab, var(--color-surface-900) 88%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-200) 22%, transparent);
	}

	:global([data-color-mode='dark']) .search-input {
		color: color-mix(in oklab, var(--color-surface-50) 92%, transparent);
	}

	:global([data-color-mode='dark']) .search-input::placeholder,
	:global([data-color-mode='dark']) .search-icon {
		color: color-mix(in oklab, var(--color-surface-50) 68%, transparent);
	}

	:global([data-color-mode='dark']) .clear-search-btn {
		color: color-mix(in oklab, var(--color-surface-50) 72%, transparent);
	}

	:global([data-color-mode='dark']) .clear-search-btn:hover {
		background: color-mix(in oklab, var(--color-surface-50) 12%, transparent);
		color: color-mix(in oklab, var(--color-surface-50) 95%, transparent);
	}

	.filter-pill {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		border-color: color-mix(in oklab, var(--color-primary-500) 22%, var(--color-surface-500) 16%);
		background: color-mix(in oklab, var(--color-primary-500) 8%, var(--color-surface-50) 92%);
		color: color-mix(in oklab, var(--color-surface-950) 82%, transparent);
	}

	.filter-pill:hover {
		background: color-mix(in oklab, var(--color-primary-500) 14%, var(--color-surface-50) 86%);
	}

	.filter-pill.filter-pill-active {
		border-color: var(--color-primary-600, var(--color-primary-500));
		background: var(--color-primary-600, var(--color-primary-500));
		color: var(--color-primary-contrast-600, var(--color-primary-contrast-500));
		box-shadow: 0 1px 2px color-mix(in oklab, var(--color-primary-900, #000) 22%, transparent);
	}

	:global([data-color-mode='dark']) .filter-pill {
		border-color: color-mix(in oklab, var(--color-primary-400) 24%, var(--color-surface-200) 16%);
		background: color-mix(in oklab, var(--color-primary-500) 14%, var(--color-surface-900) 86%);
		color: color-mix(in oklab, var(--color-surface-50) 86%, transparent);
	}

	:global([data-color-mode='dark']) .filter-pill:hover {
		background: color-mix(in oklab, var(--color-primary-500) 22%, var(--color-surface-900) 78%);
	}

	:global([data-color-mode='dark']) .filter-pill.filter-pill-active {
		border-color: var(--color-primary-500);
		background: var(--color-primary-500);
		color: var(--color-primary-contrast-500);
	}

	.section-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
	}

	.section-title-wrap {
		display: inline-flex;
		align-items: center;
		gap: 0.6rem;
	}

	.section-title {
		font-size: 1rem;
		font-weight: 700;
		color: color-mix(in oklab, var(--color-surface-950) 90%, transparent);
	}

	.section-count {
		font-size: 0.75rem;
		font-weight: 700;
		padding: 0.2rem 0.55rem;
		border-radius: 999px;
		color: color-mix(in oklab, var(--color-surface-950) 72%, transparent);
		background: color-mix(in oklab, var(--color-surface-500) 14%, transparent);
	}

	:global([data-color-mode='dark']) .section-title {
		color: color-mix(in oklab, var(--color-surface-50) 92%, transparent);
	}

	:global([data-color-mode='dark']) .section-count {
		color: color-mix(in oklab, var(--color-surface-50) 70%, transparent);
		background: color-mix(in oklab, var(--color-surface-50) 12%, transparent);
	}

	.icon-badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 1.75rem;
		height: 1.75rem;
		border-radius: 0.55rem;
	}

	.link-badge {
		background: color-mix(in oklab, var(--color-secondary-500) 26%, transparent);
		color: var(--color-secondary-800);
	}

	.file-badge {
		background: color-mix(in oklab, var(--color-primary-500) 22%, transparent);
		color: var(--color-primary-800);
	}

	:global([data-color-mode='dark']) .link-badge {
		color: var(--color-secondary-200);
	}

	:global([data-color-mode='dark']) .file-badge {
		color: var(--color-primary-200);
	}

	.resource-row {
		display: flex;
		align-items: flex-start;
		gap: 0.8rem;
		padding: 0.85rem 0.95rem;
		border-radius: 0.85rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 18%, transparent);
		transition:
			border-color 160ms ease,
			transform 160ms ease,
			background-color 160ms ease;
	}

	.resource-row:hover {
		transform: translateY(-1px);
	}

	.link-row {
		background: color-mix(in oklab, var(--color-secondary-500) 7%, var(--color-surface-50));
	}

	.file-row {
		background: color-mix(in oklab, var(--color-primary-500) 5%, var(--color-surface-50));
	}

	.resource-row.file-row {
		flex-direction: column;
	}

	.resource-row.file-row > div {
		width: 100%;
	}

	@media (min-width: 640px) {
		.resource-row.file-row {
			flex-direction: row;
			align-items: center;
		}

		.resource-row.file-row > div {
			width: auto;
		}
	}

	:global([data-color-mode='dark']) .link-row {
		background: color-mix(in oklab, var(--color-secondary-500) 10%, var(--color-surface-900));
	}

	:global([data-color-mode='dark']) .file-row {
		background: color-mix(in oklab, var(--color-primary-500) 10%, var(--color-surface-900));
	}

	.resource-row:hover {
		border-color: color-mix(in oklab, var(--color-primary-500) 40%, transparent);
	}

	.resource-title {
		color: color-mix(in oklab, var(--color-surface-950) 92%, transparent);
		font-size: 0.975rem;
		font-weight: 700;
		line-height: 1.25;
	}

	.resource-subtext {
		color: color-mix(in oklab, var(--color-surface-950) 68%, transparent);
	}

	.resource-action {
		margin-top: 0.12rem;
		flex-shrink: 0;
		color: color-mix(in oklab, var(--color-surface-950) 66%, transparent);
	}

	.file-action-label {
		color: var(--color-primary-700, var(--color-primary-600));
	}

	.cross-panel-link {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 2.75rem;
		max-width: 100%;
		padding: 0.5rem 0.75rem;
		color: var(--color-primary-700, var(--color-primary-600));
		text-decoration-color: color-mix(in oklab, var(--color-primary-500) 45%, transparent);
	}

	.cross-panel-link:hover {
		color: var(--color-primary-800, var(--color-primary-700));
		text-decoration-color: var(--color-primary-600, var(--color-primary-500));
	}

	:global([data-color-mode='dark']) .resource-title {
		color: color-mix(in oklab, var(--color-surface-50) 92%, transparent);
	}

	:global([data-color-mode='dark']) .resource-subtext,
	:global([data-color-mode='dark']) .resource-action {
		color: color-mix(in oklab, var(--color-surface-50) 68%, transparent);
	}

	:global([data-color-mode='dark']) .file-action-label,
	:global([data-color-mode='dark']) .cross-panel-link {
		color: var(--color-primary-300, var(--color-primary-200));
	}

	.file-row-unavailable,
	:global([data-color-mode='dark']) .file-row-unavailable {
		border-radius: 0;
		background: var(--color-surface-950);
		border: 1px solid var(--color-surface-800);
		cursor: default;
	}

	.file-row-unavailable:hover {
		transform: none;
		border-color: var(--color-surface-800);
	}

	h3.resource-title-unavailable,
	:global([data-color-mode='dark']) h3.resource-title-unavailable {
		color: var(--color-surface-50) !important;
	}

	.resource-subtext-unavailable,
	:global([data-color-mode='dark']) .resource-subtext-unavailable {
		color: var(--color-surface-300);
	}

	.unavailable-badge {
		flex-shrink: 0;
		border-radius: 0;
		border: 1px solid var(--color-surface-700);
		background: var(--color-surface-900);
		color: var(--color-surface-300);
		padding: 0.15rem 0.5rem;
		font-size: 0.65rem;
		font-weight: 900;
		letter-spacing: 0.16em;
		text-transform: uppercase;
	}
</style>
