<script>
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconClock3 from '@lucide/svelte/icons/clock-3';
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import IconSearch from '@lucide/svelte/icons/search';
	import { page } from '$app/state';
	import AutoLinkText from '#lib/components/ui/AutoLinkText.svelte';
	import { safeNavigationUrl } from '#lib/security/urls.js';
	import {
		buildAbsoluteUrl,
		buildCanonicalUrl,
		cleanSeoText,
		limitSeoText,
		toJsonLd
	} from '#lib/seo';

	const { data } = $props();

	const openSlug = $derived(data.initialOpenSlug || '');
	const posts = $derived(data.posts || []);
	const openPost = $derived(data.openPost || null);
	const totalCount = $derived(Number(data.totalCount ?? posts.length));
	const pageSize = $derived(Number(data.pageSize || 24));
	const currentPage = $derived(Math.max(1, Number(data.page || 1)));
	const totalPages = $derived(Math.max(1, Math.ceil(totalCount / pageSize)));
	const basePath = $derived(`/groups/${encodeURIComponent(data.group.slug)}/news`);

	const visiblePosts = $derived.by(() => {
		const items = [...posts];
		if (openPost && !items.some((post) => post.slug === openPost.slug)) {
			items.unshift(openPost);
		}
		return items;
	});

	const rangeStart = $derived(totalCount > 0 ? (currentPage - 1) * pageSize + 1 : 0);
	const rangeEnd = $derived(
		totalCount > 0 ? Math.min(totalCount, (currentPage - 1) * pageSize + posts.length) : 0
	);

	/**
	 * @param {number} pageNum
	 * @param {number} maxPages
	 * @returns {Array<number | 'ellipsis'>}
	 */
	function buildPageItems(pageNum, maxPages) {
		if (maxPages <= 7) {
			return Array.from({ length: maxPages }, (_, idx) => idx + 1);
		}
		/** @type {Array<number | 'ellipsis'>} */
		const items = [1];
		const windowStart = Math.max(2, pageNum - 1);
		const windowEnd = Math.min(maxPages - 1, pageNum + 1);

		if (windowStart > 2) {
			items.push('ellipsis');
		}
		for (let p = windowStart; p <= windowEnd; p += 1) {
			items.push(p);
		}
		if (windowEnd < maxPages - 1) {
			items.push('ellipsis');
		}
		items.push(maxPages);
		return items;
	}

	const paginationItems = $derived(buildPageItems(currentPage, totalPages));

	function formatDate(value) {
		if (!value) return 'Recently';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return 'Recently';
		return new Intl.DateTimeFormat(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		}).format(date);
	}

	function archiveHref(pageNumber) {
		const params = new URLSearchParams();
		if (data.search) params.set('q', data.search);
		if (pageNumber > 1) params.set('page', String(pageNumber));
		const query = params.toString();
		return query ? `${basePath}?${query}` : basePath;
	}

	function postToggleHref(slug) {
		const nextOpen = openSlug === slug ? '' : slug;
		const params = new URLSearchParams();
		if (data.search) params.set('q', data.search);
		if (currentPage > 1) params.set('page', String(currentPage));
		if (nextOpen) params.set('open', nextOpen);
		const query = params.toString();
		return query ? `${basePath}?${query}` : basePath;
	}

	const seoTitle = $derived.by(() =>
		cleanSeoText(
			openPost?.title
				? `${openPost.title} — ${data.group.name} Updates`
				: `${data.group.name} Updates`
		)
	);
	const seoDescription = $derived.by(() =>
		limitSeoText(
			openPost?.preview_text ||
				`${data.group.name} updates, route changes, event recaps, volunteer asks, and announcements.`,
			165
		)
	);
	const seoCanonical = $derived(
		buildCanonicalUrl(page.url, currentPage > 1 ? ['open', 'q'] : ['open', 'q', 'page'])
	);
	const seoImage = $derived.by(() => {
		const image =
			openPost?.cover_image_url || data.group.cover_photo_url || data.group.logo_url || '';
		if (!image) return '';
		try {
			return new URL(image, page.url.origin).toString();
		} catch {
			return image;
		}
	});
	const hasFilteredOrOpenQuery = $derived(
		Boolean(
			openSlug || data.search || page.url.searchParams.get('open') || page.url.searchParams.get('q')
		)
	);
	const seoStructuredData = $derived.by(() => {
		const breadcrumbs = {
			'@context': 'https://schema.org',
			'@type': 'BreadcrumbList',
			itemListElement: [
				{
					'@type': 'ListItem',
					position: 1,
					name: 'Groups',
					item: buildAbsoluteUrl(page.url.origin, '/groups')
				},
				{
					'@type': 'ListItem',
					position: 2,
					name: data.group.name,
					item: buildAbsoluteUrl(page.url.origin, `/groups/${data.group.slug}`)
				},
				{
					'@type': 'ListItem',
					position: 3,
					name: 'Updates',
					item: seoCanonical
				}
			]
		};
		const archive = {
			'@context': 'https://schema.org',
			'@type': 'CollectionPage',
			name: seoTitle,
			description: seoDescription,
			url: seoCanonical,
			mainEntity: {
				'@type': 'ItemList',
				numberOfItems: totalCount,
				itemListElement: posts.map((post, index) => ({
					'@type': 'ListItem',
					position: (currentPage - 1) * pageSize + index + 1,
					name: post.title,
					url: buildAbsoluteUrl(
						page.url.origin,
						`/groups/${data.group.slug}/news?open=${encodeURIComponent(post.slug)}`
					)
				}))
			}
		};
		return toJsonLd([breadcrumbs, archive]);
	});
</script>

<svelte:head>
	<title>{seoTitle} | 3 Feet Please</title>
	<meta name="description" content={seoDescription} />
	<meta
		name="robots"
		content={hasFilteredOrOpenQuery
			? 'noindex,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1'
			: 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1'}
	/>
	<link rel="canonical" href={seoCanonical} />

	<meta property="og:type" content="website" />
	<meta property="og:site_name" content="3 Feet Please" />
	<meta property="og:title" content={`${seoTitle} | 3 Feet Please`} />
	<meta property="og:description" content={seoDescription} />
	<meta property="og:url" content={seoCanonical} />
	{#if seoImage}
		<meta property="og:image" content={seoImage} />
	{/if}

	<meta name="twitter:card" content={seoImage ? 'summary_large_image' : 'summary'} />
	<meta name="twitter:title" content={`${seoTitle} | 3 Feet Please`} />
	<meta name="twitter:description" content={seoDescription} />
	{#if seoImage}
		<meta name="twitter:image" content={seoImage} />
	{/if}

	{@html '<script type="application/ld+json">' + seoStructuredData + '</script>'}
</svelte:head>

<div class="mx-auto w-full max-w-5xl pb-12">
	<nav
		aria-label="Breadcrumb"
		class="mb-4 flex flex-wrap items-center gap-2 text-xs font-bold tracking-[0.14em] uppercase"
	>
		<a class="text-surface-300 hover:text-primary-500" href="/groups">Groups</a>
		<span class="text-surface-500" aria-hidden="true">/</span>
		<a class="text-surface-300 hover:text-primary-500" href={`/groups/${data.group.slug}`}
			>{data.group.name}</a
		>
		<span class="text-surface-500" aria-hidden="true">/</span>
		<span class="text-primary-500">Updates</span>
	</nav>

	<!-- Hero Section -->
	<section class="news-hero" aria-labelledby="group-news-heading">
		<div class="news-hero-main">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<p
					class="text-primary-500 m-0 inline-flex items-center gap-2 text-xs font-bold tracking-[0.22em] uppercase"
				>
					<IconNewspaper class="h-4 w-4" aria-hidden="true" />
					<span>Updates Archive</span>
				</p>
				<a
					class="btn border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 inline-flex items-center gap-2 border-2 px-4 py-2 text-xs font-black uppercase"
					href={`/groups/${data.group.slug}`}
				>
					<IconChevronLeft class="h-4 w-4" />
					Back to group
				</a>
			</div>

			<h1
				id="group-news-heading"
				class="text-surface-50! m-0 mt-3 text-3xl leading-[0.94] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
			>
				{data.group.name}
			</h1>
			<p class="text-surface-300 m-0 mt-3 max-w-2xl text-sm leading-relaxed sm:text-base">
				Announcements, route changes, event recaps, volunteer asks, and public updates, newest
				first.
			</p>
		</div>

		{#if data.group.cover_photo_url}
			<div class="news-hero-media">
				<div class="bg-tertiary-500 w-2 shrink-0" aria-hidden="true"></div>
				<img
					src={data.group.cover_photo_url}
					alt={`${data.group.name} cover`}
					class="h-48 w-full object-cover md:h-full"
					loading="lazy"
				/>
			</div>
		{/if}
	</section>

	<!-- Search & Count Toolbar -->
	<section
		aria-label="Search updates archive"
		class="border-surface-800 bg-surface-900 flex flex-col gap-4 border-2 border-t-0 px-5 py-4 sm:px-6"
	>
		<form class="flex flex-col gap-2 sm:flex-row" method="GET" action={basePath}>
			<label class="min-w-0 flex-1" for="group-news-search-input">
				<span class="sr-only">Search updates</span>
				<input
					id="group-news-search-input"
					type="search"
					name="q"
					value={data.search || ''}
					placeholder="Search updates by keyword…"
					autocomplete="off"
					class="input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 w-full border-2"
				/>
			</label>
			<div class="flex items-center gap-2">
				<button
					type="submit"
					class="btn preset-filled-primary-500 inline-flex items-center gap-2 px-5 py-2.5 text-xs font-black uppercase"
				>
					<IconSearch class="h-4 w-4" aria-hidden="true" />
					<span>Search</span>
				</button>
				{#if data.search}
					<a
						href={basePath}
						class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2 px-4 py-2.5 text-xs font-black uppercase"
					>
						Clear
					</a>
				{/if}
			</div>
		</form>

		<div class="flex flex-wrap items-center justify-between gap-2 text-xs" aria-live="polite">
			<p class="text-surface-200 m-0 font-bold tracking-[0.12em] uppercase">
				{#if data.search}
					{totalCount} {totalCount === 1 ? 'update' : 'updates'} matching “{data.search}”
				{:else}
					{totalCount} archived {totalCount === 1 ? 'update' : 'updates'}
				{/if}
			</p>
			{#if totalCount > 0}
				<p class="text-surface-300 m-0 tabular-nums">
					Showing {rangeStart}–{rangeEnd} of {totalCount}
					{#if totalPages > 1}
						· Page {currentPage} of {totalPages}
					{/if}
				</p>
			{/if}
		</div>
	</section>

	<!-- Posts List -->
	{#if visiblePosts.length}
		<div class="mt-6 flex flex-col gap-4">
			{#each visiblePosts as post, i (post.id || post.slug)}
				{@const isExpanded = openSlug === post.slug}
				{@const detail = isExpanded && openPost?.slug === post.slug ? openPost : null}
				{@const toggleHref = postToggleHref(post.slug)}

				<article class="news-card {isExpanded ? 'expanded' : ''}">
					<div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
						<div class="min-w-0 flex-1">
							<div
								class="text-surface-300 flex flex-wrap items-center gap-3 text-xs font-bold tracking-[0.14em] uppercase"
							>
								<span class="text-tertiary-500 font-black italic tabular-nums">
									{String((currentPage - 1) * pageSize + i + 1).padStart(2, '0')}
								</span>
								<span>{formatDate(post.published_at || post.created_at)}</span>
								{#if post.source_url}
									<span
										class="bg-secondary-500 text-surface-50 px-2 py-0.5 text-[0.65rem] font-black tracking-[0.12em] uppercase"
									>
										Imported archive
									</span>
								{/if}
								{#if detail?.estimatedReadMinutes}
									<span class="inline-flex items-center gap-1">
										<IconClock3 class="h-3.5 w-3.5" aria-hidden="true" />
										{detail.estimatedReadMinutes} min read
									</span>
								{/if}
							</div>

							<h2
								class="text-surface-50! m-0 mt-2 text-xl leading-snug font-black uppercase sm:text-2xl"
							>
								<a
									class="hover:text-primary-500 inline-flex items-center gap-2 text-inherit! no-underline"
									href={toggleHref}
									data-sveltekit-noscroll
									data-sveltekit-replacestate
									aria-expanded={isExpanded}
									aria-controls={detail ? `news-post-body-${post.id}` : undefined}
								>
									<span>{post.title}</span>
								</a>
							</h2>

							{#if post.preview_text}
								<AutoLinkText
									text={post.preview_text}
									plainText
									className="text-surface-300 mt-2 block line-clamp-2 text-sm leading-relaxed"
								/>
							{/if}
						</div>

						<div class="shrink-0 sm:pt-1">
							<a
								href={toggleHref}
								data-sveltekit-noscroll
								data-sveltekit-replacestate
								aria-expanded={isExpanded}
								aria-label={isExpanded ? `Close ${post.title}` : `Read ${post.title}`}
								class="btn {isExpanded
									? 'border-surface-500 bg-surface-950 text-surface-50 border-2'
									: 'preset-filled-primary-500'} inline-flex items-center gap-1.5 px-4 py-2 text-xs font-black uppercase"
							>
								{#if isExpanded}
									<span>Close</span>
									<IconChevronUp class="h-4 w-4" aria-hidden="true" />
								{:else}
									<span>Read</span>
									<IconArrowRight class="h-4 w-4" aria-hidden="true" />
								{/if}
							</a>
						</div>
					</div>

					{#if detail}
						<div id={`news-post-body-${post.id}`} class="border-surface-800 mt-5 border-t-2 pt-5">
							{#if detail.cover_image_url}
								<img
									src={detail.cover_image_url}
									alt={detail.title}
									loading="lazy"
									class="border-surface-800 mb-5 max-h-96 w-full border-2 object-cover"
								/>
							{/if}

							{#if detail.source_name || detail.source_published_at || safeNavigationUrl(detail.source_url)}
								<div
									class="text-surface-300 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
								>
									{#if detail.source_name}
										<span>{detail.source_name}</span>
									{/if}
									{#if detail.source_published_at}
										<span>Originally published {formatDate(detail.source_published_at)}</span>
									{/if}
									{#if safeNavigationUrl(detail.source_url)}
										<a
											href={safeNavigationUrl(detail.source_url)}
											target="_blank"
											rel="noopener noreferrer"
											class="text-primary-500 font-bold underline underline-offset-2"
										>
											View source
										</a>
									{/if}
								</div>
							{/if}

							<div class="prose prose-invert news-prose max-w-none">
								{@html detail.bodyHtml}
							</div>
						</div>
					{/if}
				</article>
			{/each}
		</div>

		{#if totalPages > 1}
			<nav
				class="border-surface-800 bg-surface-900 mt-8 flex flex-wrap items-center justify-between gap-3 border-2 p-4"
				aria-label="Updates archive pages"
			>
				<div>
					{#if currentPage > 1}
						<a
							href={archiveHref(currentPage - 1)}
							class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2 px-4 py-2 text-xs font-black uppercase"
						>
							Previous
						</a>
					{/if}
				</div>

				<div class="flex flex-wrap items-center justify-center gap-1.5">
					{#each paginationItems as item, idx (item === 'ellipsis' ? `ellipsis-${idx}` : item)}
						{#if item === 'ellipsis'}
							<span class="text-surface-400 px-2 text-xs font-black" aria-hidden="true">…</span>
						{:else}
							<a
								href={archiveHref(item)}
								aria-current={item === currentPage ? 'page' : undefined}
								aria-label={`Page ${item}`}
								class="inline-flex min-h-9 min-w-9 items-center justify-center border-2 px-3 py-1.5 text-xs font-black tabular-nums no-underline {item ===
								currentPage
									? 'border-primary-500 bg-primary-500 text-surface-950'
									: 'border-surface-600 bg-surface-950 text-surface-50 hover:border-primary-500'}"
							>
								{item}
							</a>
						{/if}
					{/each}
				</div>

				<div>
					{#if currentPage < totalPages}
						<a
							href={archiveHref(currentPage + 1)}
							class="btn border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 border-2 px-4 py-2 text-xs font-black uppercase"
						>
							Older updates
						</a>
					{/if}
				</div>
			</nav>
		{/if}
	{:else}
		<section
			class="border-surface-800 bg-surface-900 border-t-secondary-500 mt-6 border-2 border-t-4 p-10 text-center"
		>
			<div
				class="bg-surface-950 border-surface-700 text-primary-500 mx-auto flex h-14 w-14 items-center justify-center border-2"
				aria-hidden="true"
			>
				<IconNewspaper class="h-7 w-7" />
			</div>
			{#if data.search}
				<h2 class="text-surface-50! m-0 mt-4 text-xl font-black uppercase">No matching updates</h2>
				<p class="text-surface-300 m-0 mt-2 text-sm">
					No published updates matched “{data.search}”.
				</p>
				<div class="mt-5">
					<a
						href={basePath}
						class="btn preset-filled-primary-500 inline-flex items-center px-5 py-2.5 text-xs font-black uppercase"
					>
						Clear search
					</a>
				</div>
			{:else}
				<h2 class="text-surface-50! m-0 mt-4 text-xl font-black uppercase">No updates yet</h2>
				<p class="text-surface-300 m-0 mt-2 text-sm">
					Check back soon for updates from {data.group.name}.
				</p>
			{/if}
		</section>
	{/if}
</div>

<style>
	.news-hero {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		background: var(--color-surface-950);
		border: 2px solid var(--color-surface-800);
		border-left: 4px solid var(--color-primary-500);
	}

	@media (min-width: 768px) {
		.news-hero:has(.news-hero-media) {
			grid-template-columns: minmax(0, 1.35fr) minmax(0, 0.85fr);
		}
	}

	.news-hero-main {
		padding: 1.5rem;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
	}

	@media (min-width: 640px) {
		.news-hero-main {
			padding: 2rem;
		}
	}

	.news-hero-media {
		display: flex;
		min-height: 12rem;
		border-top: 2px solid var(--color-surface-800);
	}

	@media (min-width: 768px) {
		.news-hero-media {
			border-top: 0;
			border-left: 2px solid var(--color-surface-800);
		}
	}

	.news-card {
		background: var(--color-surface-900);
		border: 2px solid var(--color-surface-800);
		padding: 1.25rem;
	}

	.news-card:hover {
		border-color: var(--color-surface-600);
	}

	.news-card.expanded {
		background: var(--color-surface-950);
		border-color: var(--color-surface-700);
		border-top: 4px solid var(--color-primary-500);
	}
</style>
