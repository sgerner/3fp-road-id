<script>
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconFolderOpen from '@lucide/svelte/icons/folder-open';
	import IconLink from '@lucide/svelte/icons/link';
	import IconSearch from '@lucide/svelte/icons/search';
	import { page } from '$app/state';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import PageTitle from '#lib/components/ui/PageTitle.svelte';
	import {
		buildGroupAssetSearchHref,
		cleanGroupAssetSearchQuery,
		filterGroupAssetsByQuery,
		parseGroupAssetSearchParams
	} from '#lib/groups/assets';
	import { optimizedImageUrl } from '#lib/media/optimized';
	import { fade } from 'svelte/transition';

	/** @type {Record<string, any>} */
	let { data } = $props();

	const site = $derived(data.site);
	const group = $derived(site.group);
	const basePath = $derived(data.basePath ?? site?.basePath ?? '');
	const assetsBaseHref = $derived(`${basePath}/assets`);
	const logoImageHref = $derived(optimizedImageUrl(group?.logo_url, { width: 128, quality: 58 }));
	const pageStyleClass = $derived(
		`hero-mode-${site.siteConfig?.hero_style || 'immersive'} panel-${site.siteConfig?.panel_style || 'glass'} tone-${site.siteConfig?.panel_tone || 'surface'}`
	);

	const ALLOWED_MICROSITE_CATEGORIES = ['all', 'files', 'links'];

	const urlFilter = $derived(
		parseGroupAssetSearchParams(page.url.searchParams, {
			defaultCategory: data.category || 'all',
			allowedCategories: ALLOWED_MICROSITE_CATEGORIES
		})
	);

	const activeCategory = $derived(
		urlFilter.hasExplicitCategory ? urlFilter.category : data.category || urlFilter.category
	);

	const serverQuery = $derived(
		typeof data.q === 'string'
			? cleanGroupAssetSearchQuery(data.q)
			: cleanGroupAssetSearchQuery(page.url.searchParams.get('q'))
	);

	let searchQuery = $derived(serverQuery);

	const IMAGE_EXTENSIONS = /\.(avif|bmp|gif|heic|heif|ico|jpe?g|jfif|png|svg|webp)$/i;

	function getAssetName(asset) {
		return (asset?.file_name || asset?.title || asset?.href || '').toLowerCase();
	}

	function isImageAsset(asset) {
		const mime = String(asset?.mime_type || '').toLowerCase();
		if (mime.startsWith('image/')) return true;
		return IMAGE_EXTENSIONS.test(getAssetName(asset));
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

	function categoryHref(categorySlug) {
		return buildGroupAssetSearchHref(assetsBaseHref, {
			category: categorySlug,
			q: searchQuery,
			omitAllCategory: true
		});
	}

	const clearSearchHref = $derived(
		buildGroupAssetSearchHref(assetsBaseHref, {
			category: activeCategory,
			q: '',
			omitAllCategory: true
		})
	);

	const hasActiveQuery = $derived(Boolean(searchQuery.trim() || serverQuery));

	const normalized = $derived(normalizeAssets(site.assetBuckets));
	const filteredLinks = $derived(filterGroupAssetsByQuery(normalized.links, searchQuery));
	const filteredFiles = $derived(filterGroupAssetsByQuery(normalized.files, searchQuery));
	const showLinks = $derived(activeCategory === 'all' || activeCategory === 'links');
	const showFiles = $derived(activeCategory === 'all' || activeCategory === 'files');
	const visibleLinks = $derived(showLinks ? filteredLinks : []);
	const visibleFiles = $derived(showFiles ? filteredFiles : []);
	const totalCount = $derived(normalized.links.length + normalized.files.length);

	const categoryTabs = $derived([
		{ slug: 'all', label: 'All', count: totalCount },
		{ slug: 'files', label: 'Files', count: normalized.files.length },
		{ slug: 'links', label: 'Links', count: normalized.links.length }
	]);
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
				{#if group?.logo_url}
					<img
						src={logoImageHref}
						alt="{group.name} logo"
						class="ring-surface-50/10 h-14 w-14 flex-shrink-0 rounded-xl object-cover shadow-lg ring-2"
						decoding="async"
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
		<div class="glass-card border-surface-500/20 space-y-4 rounded-2xl border p-4">
			<nav aria-label="Resource categories" class="category-tabs flex flex-wrap gap-2">
				{#each categoryTabs as tab (tab.slug)}
					{@const isActive = activeCategory === tab.slug}
					<a
						href={categoryHref(tab.slug)}
						class="category-tab {isActive ? 'is-active' : ''}"
						aria-current={isActive ? 'page' : undefined}
					>
						<span>{tab.label}</span>
						<span class="category-tab-count">{tab.count}</span>
					</a>
				{/each}
			</nav>

			<form method="GET" action={assetsBaseHref} class="flex flex-col gap-2">
				<label for="microsite-asset-search" class="search-label">
					Search {activeCategory === 'files'
						? 'files'
						: activeCategory === 'links'
							? 'links'
							: 'links and files'}
				</label>
				{#if activeCategory !== 'all'}
					<input type="hidden" name="bucket" value={activeCategory} />
				{/if}
				<div class="flex flex-col gap-2 sm:flex-row">
					<div class="relative min-w-0 flex-1">
						<IconSearch
							class="search-icon pointer-events-none absolute top-1/2 left-3 h-5 w-5 -translate-y-1/2"
							aria-hidden="true"
						/>
						<input
							id="microsite-asset-search"
							name="q"
							type="search"
							placeholder="Search {activeCategory === 'files'
								? 'files'
								: activeCategory === 'links'
									? 'links'
									: 'links and files'}..."
							bind:value={searchQuery}
							class="search-input min-h-11 w-full rounded-xl border py-3 pr-4 pl-10 text-base focus:ring-2 focus:outline-none"
						/>
					</div>
					<div class="flex flex-wrap items-center gap-2">
						<button type="submit" class="btn preset-filled-primary-500 min-h-11">Search</button>
						{#if hasActiveQuery}
							<a
								href={clearSearchHref}
								onclick={() => {
									searchQuery = '';
								}}
								class="btn preset-tonal-surface min-h-11"
							>
								Clear
							</a>
						{/if}
					</div>
				</div>
			</form>
		</div>
	</section>

	<section class="mx-auto w-full max-w-5xl space-y-5 px-4 pb-8 md:px-6">
		{#if visibleLinks.length}
			<div class="glass-card border-surface-500/20 rounded-2xl border p-4 sm:p-5">
				<div class="section-head">
					<div class="section-title-wrap">
						<div class="icon-badge link-badge">
							<IconLink class="h-4.5 w-4.5" aria-hidden="true" />
						</div>
						<h2 class="section-title">Links</h2>
					</div>
					<span class="section-count">{visibleLinks.length}</span>
				</div>
				<div class="mt-3 space-y-2.5">
					{#each visibleLinks as asset, index (asset.id ?? `${asset.href ?? asset.title ?? 'link'}-${index}`)}
						<a
							href={asset.href}
							target="_blank"
							rel="noopener noreferrer"
							class="resource-row link-row"
							data-scroll-reveal="stagger"
						>
							<div class="min-w-0 flex-1">
								<h3 class="resource-title">{asset.title}</h3>
								{#if asset.description}
									<AutoLinkText
										text={asset.description}
										plainText
										className="resource-subtext block line-clamp-2 text-sm"
									/>
								{/if}
							</div>
							<IconExternalLink class="resource-action h-4 w-4" aria-hidden="true" />
						</a>
					{/each}
				</div>
			</div>
		{/if}

		{#if visibleFiles.length}
			<div class="glass-card border-surface-500/20 rounded-2xl border p-4 sm:p-5">
				<div class="section-head">
					<div class="section-title-wrap">
						<div class="icon-badge file-badge">
							<IconFileText class="h-4.5 w-4.5" aria-hidden="true" />
						</div>
						<h2 class="section-title">Files</h2>
					</div>
					<span class="section-count">{visibleFiles.length}</span>
				</div>
				<div class="mt-3 space-y-2.5">
					{#each visibleFiles as asset, index (asset.id ?? `${asset.href ?? asset.title ?? 'file'}-${index}`)}
						<a
							href={asset.href}
							target="_blank"
							rel="noopener noreferrer"
							class="resource-row file-row"
							data-scroll-reveal="stagger"
						>
							<div class="min-w-0 flex-1">
								<h3 class="resource-title">{asset.title}</h3>
								{#if asset.description}
									<AutoLinkText
										text={asset.description}
										plainText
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
							<IconExternalLink class="resource-action h-4 w-4" aria-hidden="true" />
						</a>
					{/each}
				</div>
			</div>
		{/if}

		{#if !visibleLinks.length && !visibleFiles.length}
			<div class="glass-card border-surface-500/20 rounded-2xl border p-12 text-center">
				<div
					class="bg-surface-500/12 mx-auto flex h-16 w-16 items-center justify-center rounded-full"
				>
					<IconFolderOpen class="text-surface-700-200 h-7 w-7" aria-hidden="true" />
				</div>
				<h2 class="text-surface-950-50 mt-4 text-xl font-bold">
					{searchQuery
						? activeCategory === 'files'
							? 'No matching files'
							: activeCategory === 'links'
								? 'No matching links'
								: 'No matching resources'
						: 'No resources yet'}
				</h2>
				<p class="text-surface-700-300 mt-2 text-sm">
					{searchQuery
						? 'Try a different search term.'
						: 'Links and files will appear here once they are added.'}
				</p>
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

	.category-tab {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		min-height: 2.5rem;
		padding: 0.4rem 0.85rem;
		border-radius: 0.75rem;
		font-size: 0.8125rem;
		font-weight: 700;
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 24%, transparent);
		background: color-mix(in oklab, var(--color-surface-50) 72%, transparent);
		color: color-mix(in oklab, var(--color-surface-950) 82%, transparent);
		transition:
			background-color 150ms ease,
			border-color 150ms ease,
			color 150ms ease;
	}

	.category-tab.is-active {
		background: color-mix(in oklab, var(--color-primary-500) 20%, var(--color-surface-50));
		border-color: color-mix(in oklab, var(--color-primary-500) 55%, transparent);
		color: color-mix(in oklab, var(--color-surface-950) 96%, transparent);
	}

	.category-tab-count {
		font-size: 0.72rem;
		font-variant-numeric: tabular-nums;
		padding: 0.1rem 0.45rem;
		border-radius: 999px;
		background: color-mix(in oklab, var(--color-surface-500) 14%, transparent);
	}

	:global([data-color-mode='dark']) .category-tab {
		background: color-mix(in oklab, var(--color-surface-900) 82%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-200) 18%, transparent);
		color: color-mix(in oklab, var(--color-surface-50) 84%, transparent);
	}

	:global([data-color-mode='dark']) .category-tab.is-active {
		background: color-mix(in oklab, var(--color-primary-500) 24%, var(--color-surface-900));
		border-color: color-mix(in oklab, var(--color-primary-400) 55%, transparent);
		color: color-mix(in oklab, var(--color-surface-50) 98%, transparent);
	}

	:global([data-color-mode='dark']) .category-tab-count {
		background: color-mix(in oklab, var(--color-surface-50) 12%, transparent);
	}

	.search-label {
		font-size: 0.75rem;
		font-weight: 700;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		color: color-mix(in oklab, var(--color-surface-950) 72%, transparent);
	}

	:global([data-color-mode='dark']) .search-label {
		color: color-mix(in oklab, var(--color-surface-50) 76%, transparent);
	}

	.search-input {
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 24%, transparent);
		background: color-mix(in oklab, var(--color-surface-50) 86%, transparent);
		color: color-mix(in oklab, var(--color-surface-950) 90%, transparent);
	}

	.search-input::placeholder {
		color: color-mix(in oklab, var(--color-surface-950) 45%, transparent);
	}

	.search-input:focus {
		border-color: var(--color-primary-500);
	}

	.search-icon {
		color: color-mix(in oklab, var(--color-surface-950) 45%, transparent);
	}

	:global([data-color-mode='dark']) .search-input {
		background: color-mix(in oklab, var(--color-surface-900) 88%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-200) 22%, transparent);
		color: color-mix(in oklab, var(--color-surface-50) 92%, transparent);
	}

	:global([data-color-mode='dark']) .search-input::placeholder,
	:global([data-color-mode='dark']) .search-icon {
		color: color-mix(in oklab, var(--color-surface-50) 50%, transparent);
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
		color: color-mix(in oklab, var(--color-surface-950) 62%, transparent);
	}

	.resource-action {
		margin-top: 0.12rem;
		flex-shrink: 0;
		color: color-mix(in oklab, var(--color-surface-950) 50%, transparent);
	}

	:global([data-color-mode='dark']) .resource-title {
		color: color-mix(in oklab, var(--color-surface-50) 92%, transparent);
	}

	:global([data-color-mode='dark']) .resource-subtext,
	:global([data-color-mode='dark']) .resource-action {
		color: color-mix(in oklab, var(--color-surface-50) 68%, transparent);
	}
</style>
